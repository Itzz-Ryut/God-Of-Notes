import "dotenv/config";
import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import jwt from "jsonwebtoken";
import { io as connectSocket } from "socket.io-client";
import * as Y from "yjs";
import express from "express";
import { assertLifecycleTestTarget, verifyLifecycleTestIdentity, assertNoPreexistingOrphans } from "../../database/lifecycleTestSafety.js";

// Fail before importing the application pool or connecting anywhere unexpected.
assertLifecycleTestTarget(process.env.DATABASE_URL);

const testOrigin = new URL(process.env.FRONTEND_URL || 'http://localhost:5173').origin;
process.env.FRONTEND_URL = testOrigin;
const { strictContent } = await import('../../shared/prosemirrorSchema.js');
const { default: pool } = await import("../../database/pool.js");
const { default: transaction, afterCommit } = await import("../../database/transaction.js");
const docs = await import("./documents.service.js");
const workspaces = await import("../workspaces/workspaces.service.js");
const auth = await import("../authorization/authorization.service.js");
const { deleteCurrentUser } = await import("../users/users.service.js");
const { resolveCollaborationAccess } = await import("../collaboration/collaboration.authorization.js");
const { persistCollaborationState } = await import("../collaboration/collaboration.persistence.js");
const realtime = await import("../collaboration/realtime/realtime.handler.js");
const { default: documentRoutes } = await import("./documents.routes.js");
const { default: errorHandler } = await import("../../middleware/errorHandler.js");

const userIds = [], workspaceIds = [], documentIds = [], sockets = [];
let owner, editor, viewer, outsider, server, transport, endpoint;
let failNextPersist = false, failNextPublish = false, fixturesStarted = false;
const content = (text = "original") => ({ version: 1, blocks: [{ type: "paragraph", text }] });
const reject = (promise, statusCode) => assert.rejects(promise, { statusCode });
const row = async (id) => (await pool.query("SELECT * FROM documents WHERE id = $1", [id])).rows[0];

// Verify every checked-out connection before any fixture or service mutation.
const originalConnect = pool.connect.bind(pool);
pool.connect = (callback) => {
  const verified = originalConnect().then(async (client) => {
    try {
      await verifyLifecycleTestIdentity(client);
      return client;
    } catch (error) { client.release(); throw error; }
  });
  if (!callback) return verified;
  verified.then((client) => callback(null, client, client.release.bind(client)), callback);
};

const user = async () => {
  const id = randomUUID(); userIds.push(id);
  await pool.query(`INSERT INTO users (id, username, email, email_verified, identity_color)
    VALUES ($1, $2, $3, true, '#123456')`, [id, `lc_${id.slice(0, 20)}`, `${id}@lifecycle.invalid`]);
  return { id };
};
const workspace = async (actor = editor) => {
  const { workspace: result } = await workspaces.createWorkspaceForUser(actor, { name: "Lifecycle fixture" });
  workspaceIds.push(result.id);
  return result.id;
};
const document = async (actor = owner) => {
  const { document: result } = await docs.createDocumentForUser(actor, { title: "Lifecycle fixture", content: content() });
  documentIds.push(result.id);
  // Fixtures deliberately give the destination manager effective source editing.
  if (actor.id !== editor.id) await auth.grantDocumentPermission(actor.id, result.id, editor.id, "EDITOR");
  return result.id;
};
const associate = (workspaceId, documentId, actor = editor) => workspaces.addWorkspaceDocumentForUser(actor, workspaceId, documentId);
const orphan = async () => {
  const id = await document(), ws = await workspace();
  await associate(ws, id);
  await docs.trashDocumentForUser(owner, id);
  await docs.permanentlyRemoveDocumentForUser(owner, id);
  await workspaces.removeWorkspaceDocumentForUser(editor, ws, id);
  return { id, ws };
};
const socket = async (actor) => {
  const result = connectSocket(endpoint, { transports: ["websocket"], auth: {
    token: jwt.sign({}, process.env.JWT_SECRET, { subject: actor.id, expiresIn: "5m" }),
  }, reconnection: false });
  sockets.push(result);
  await once(result, "connect");
  return result;
};
const event = (socket, name) => Promise.race([
  once(socket, name).then(([payload]) => payload),
  new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error(`Timeout: ${name}`)), 3000); timer.unref(); }),
]);
const join = async (socket, id) => {
  const synced = event(socket, "document:synced");
  socket.emit("document:join", { documentId: id });
  return synced;
};

before(async () => {
  await assertNoPreexistingOrphans(pool);
  fixturesStarted = true;
  owner = await user(); editor = await user(); viewer = await user(); outsider = await user();
  const app = express(); app.use(express.json());
  app.use("/api/documents", documentRoutes); app.use(errorHandler);
  server = createServer(app); transport = realtime.attachRealtimeTransport(server, {
    persist: (...args) => {
      if (failNextPersist) { failNextPersist = false; throw new Error("injected persistence failure"); }
      return persistCollaborationState(...args);
    },
    publish: (...args) => {
      if (failNextPublish) { failNextPublish = false; throw new Error("injected publication failure"); }
      return realtime.publishAuthorized(...args);
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (!fixturesStarted) { await pool.end(); return; }
  for (const socket of sockets) socket.disconnect();
  await transport?.cleanup();
  assert.equal(realtime.realtimeSessionRegistry.connectionCount(), 0);
  assert.equal(realtime.realtimeSessionRegistry.sessionCount(), 0);
  await transaction(async (client) => {
    await client.query("DELETE FROM workspaces WHERE id = ANY($1::uuid[])", [workspaceIds]);
    await client.query("DELETE FROM documents WHERE id = ANY($1::uuid[])", [documentIds]);
    await client.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [userIds]);
  });
  for (const [table, ids] of [["workspaces", workspaceIds], ["documents", documentIds], ["users", userIds]]) {
    assert.equal((await pool.query(`SELECT id FROM ${table} WHERE id = ANY($1::uuid[])`, [ids])).rowCount, 0);
  }
  console.log("Database identity verified on every checkout; all lifecycle fixtures removed.");
  await pool.end();
});

test("LC-D01/D02/D10: trash revokes direct grants, preserves workspace editing and personal viewing", async () => {
  const id = await document(), ws = await workspace(); await associate(ws, id);
  await auth.grantDocumentPermission(owner.id, id, viewer.id, "EDITOR");
  await docs.trashDocumentForUser(owner, id);
  assert.equal((await pool.query("SELECT * FROM document_permissions WHERE document_id=$1", [id])).rowCount, 0);
  await docs.updateDocumentForUser(editor, id, { title: "Workspace edit", content: content("edited") });
  await docs.getDocumentForUser(owner, id);
  await reject(docs.updateDocumentForUser(owner, id, { title: "Denied", content: content() }), 403);
  await reject(docs.getDocumentForUser(viewer, id), 403);
  assert.equal((await resolveCollaborationAccess(editor.id, id)).access, "EDIT");
  assert.equal((await resolveCollaborationAccess(owner.id, id)).access, "VIEW");
  assert.equal((await resolveCollaborationAccess(viewer.id, id)).access, "DENY");
  await docs.restoreDocumentForUser(owner, id);
  await reject(docs.getDocumentForUser(viewer, id), 403);
});

test("ACTIVE permission precedence remains owner > direct > workspace", async () => {
  const id = await document(), ws = await workspace(); await associate(ws, id);
  await auth.updateDocumentPermission(owner.id, id, editor.id, "VIEWER");
  assert.deepEqual(await auth.resolveDocumentAccess(editor.id, id), { permission: "VIEWER", source: "DIRECT" });
  await reject(docs.updateDocumentForUser(editor, id, { title: "Denied", content: content() }), 403);
  await docs.trashDocumentForUser(owner, id);
  assert.deepEqual(await auth.resolveDocumentAccess(editor.id, id), { permission: "EDITOR", source: "WORKSPACE" });
});

test("LC-D03: personal removal with associations becomes ACTIVE and ownerless", async () => {
  const id = await document(), ws = await workspace(); await associate(ws, id);
  await docs.trashDocumentForUser(owner, id); await docs.permanentlyRemoveDocumentForUser(owner, id);
  const result = await row(id);
  assert.equal(result.document_state, "ACTIVE"); assert.equal(result.owner_id, null); assert.equal(result.orphaned_at, null);
  assert.equal(result.created_by, owner.id);
  await reject(docs.restoreDocumentForUser(owner, id), 403);
  await reject(docs.getDocumentForUser(owner, id), 403);
});

test("LC-D04: removal without associations starts seven-day retention and denies normal access", async () => {
  const id = await document(); await docs.trashDocumentForUser(owner, id);
  await docs.permanentlyRemoveDocumentForUser(owner, id);
  const result = await row(id);
  assert.equal(result.document_state, "ORPHANED"); assert.equal(result.owner_id, null); assert.ok(result.orphaned_at);
  await reject(docs.getDocumentForUser(owner, id), 403);
  assert.equal((await resolveCollaborationAccess(owner.id, id)).access, "DENY");
  assert.equal((await persistCollaborationState(id, content(), undefined, editor.id)).ok, false);
});

test("LC-D05: final association removal orphans; other workspaces protect content", async () => {
  const id = await document(), first = await workspace(), second = await workspace();
  await associate(first, id); await associate(second, id); await docs.trashDocumentForUser(owner, id);
  await docs.permanentlyRemoveDocumentForUser(owner, id);
  await workspaces.removeWorkspaceDocumentForUser(editor, first, id);
  assert.equal((await row(id)).document_state, "ACTIVE");
  await workspaces.removeWorkspaceDocumentForUser(editor, second, id);
  assert.equal((await row(id)).document_state, "ORPHANED");
});

test("Association removal preserves owned documents", async () => {
  const id = await document(), ws = await workspace(); await associate(ws, id);
  await workspaces.removeWorkspaceDocumentForUser(editor, ws, id);
  assert.equal((await row(id)).owner_id, owner.id); assert.equal((await row(id)).document_state, "ACTIVE");
});

test("LC-D06/D07: ordinary restore/add cannot adopt; workspace owner can explicitly adopt historical content", async () => {
  const { id, ws } = await orphan();
  await reject(workspaces.restoreWorkspaceDocumentForUser(editor, ws, id), 409);
  await reject(associate(ws, id), 409);
  await docs.adoptOrphanedDocumentForUser(editor, id, ws);
  const result = await row(id);
  assert.equal(result.document_state, "ACTIVE"); assert.equal(result.owner_id, null); assert.equal(result.orphaned_at, null);
  assert.equal((await auth.resolveDocumentAccess(editor.id, id)).permission, "EDITOR");
});

test("LC-D07: adoption rejects unrelated workspace, non-owner and trashed workspace", async () => {
  const { id, ws } = await orphan(), unrelated = await workspace();
  await reject(docs.adoptOrphanedDocumentForUser(editor, id, unrelated), 403);
  await workspaces.addWorkspaceMemberForUser(editor, ws, { userId: viewer.id, role: "EDITOR" });
  await reject(docs.adoptOrphanedDocumentForUser(viewer, id, ws), 403);
  await workspaces.trashWorkspaceForUser(editor, ws);
  await reject(docs.adoptOrphanedDocumentForUser(editor, id, ws), 403);
  assert.equal((await row(id)).document_state, "ORPHANED");
});

test("LC-D08: adoption at seven days is rejected even before cleanup, and rolls back association activation", async () => {
  const { id, ws } = await orphan();
  await pool.query("UPDATE documents SET orphaned_at=clock_timestamp()-INTERVAL '7 days' WHERE id=$1", [id]);
  await reject(docs.adoptOrphanedDocumentForUser(editor, id, ws), 409);
  assert.equal((await pool.query("SELECT association_state FROM workspace_documents WHERE workspace_id=$1 AND document_id=$2", [ws, id])).rows[0].association_state, "WORKSPACE_TRASHED");
});

test("LC-D09: trashed workspace protects active associations but denies access until restore", async () => {
  const id = await document(), ws = await workspace(); await associate(ws, id);
  await workspaces.trashWorkspaceForUser(editor, ws); await docs.trashDocumentForUser(owner, id);
  await docs.permanentlyRemoveDocumentForUser(owner, id);
  assert.equal((await row(id)).document_state, "ACTIVE");
  await reject(docs.getDocumentForUser(editor, id), 403);
  await workspaces.restoreWorkspaceForUser(editor, ws);
  await docs.getDocumentForUser(editor, id);
  await workspaces.trashWorkspaceForUser(editor, ws);
  await workspaces.permanentlyDeleteWorkspaceForUser(editor, ws);
  assert.equal((await row(id)).document_state, "ORPHANED");
});

test("Workspace permanent deletion preserves owned and other-workspace documents", async () => {
  const owned = await document(), shared = await document(), first = await workspace(), second = await workspace();
  await associate(first, owned); await associate(first, shared); await associate(second, shared);
  await docs.trashDocumentForUser(owner, shared); await docs.permanentlyRemoveDocumentForUser(owner, shared);
  await workspaces.trashWorkspaceForUser(editor, first); await workspaces.permanentlyDeleteWorkspaceForUser(editor, first);
  assert.equal((await row(owned)).owner_id, owner.id); assert.equal((await row(shared)).document_state, "ACTIVE");
});

test("Invalid document/workspace transitions and permission boundaries are rejected", async () => {
  const id = await document(), ws = await workspace();
  await reject(docs.permanentlyRemoveDocumentForUser(owner, id), 409);
  await reject(docs.restoreDocumentForUser(owner, id), 409);
  await reject(docs.trashDocumentForUser(outsider, id), 403);
  await reject(workspaces.permanentlyDeleteWorkspaceForUser(editor, ws), 409);
  await reject(workspaces.trashWorkspaceForUser(outsider, ws), 403);
  await reject(docs.adoptOrphanedDocumentForUser(editor, id, ws), 409);
  await docs.trashDocumentForUser(owner, id);
  await reject(docs.trashDocumentForUser(owner, id), 409);
  await reject(auth.grantDocumentPermission(owner.id, id, viewer.id, "EDITOR"), 409);
  await reject(docs.restoreDocumentForUser(outsider, id), 403);
});

test("Account deletion classifies owned trash consistently and preserves workspace-managed content", async () => {
  const actor = await user(), protectedId = await document(actor), orphanId = await document(actor), ws = await workspace();
  await associate(ws, protectedId); await docs.trashDocumentForUser(actor, protectedId);
  await docs.trashDocumentForUser(actor, orphanId); await deleteCurrentUser(actor);
  assert.equal((await row(protectedId)).owner_id, null); assert.equal((await row(protectedId)).document_state, "ACTIVE");
  assert.equal((await row(orphanId)).document_state, "ORPHANED");
});

test("Concurrent final removals cannot leave an ownerless ACTIVE document", async () => {
  const id = await document(), first = await workspace(), second = await workspace();
  await associate(first, id); await associate(second, id); await docs.trashDocumentForUser(owner, id);
  await docs.permanentlyRemoveDocumentForUser(owner, id);
  await Promise.all([workspaces.removeWorkspaceDocumentForUser(editor, first, id), workspaces.removeWorkspaceDocumentForUser(editor, second, id)]);
  assert.equal((await row(id)).document_state, "ORPHANED");
});

test("Concurrent restore/permanent removal revalidates ownership and state", async () => {
  const id = await document(); await docs.trashDocumentForUser(owner, id);
  const results = await Promise.allSettled([docs.restoreDocumentForUser(owner, id), docs.permanentlyRemoveDocumentForUser(owner, id)]);
  assert.equal(results.slice(0, 2).filter((result) => result.status === "fulfilled").length, 1);
  const result = await row(id); assert.ok(["ACTIVE", "ORPHANED"].includes(result.document_state));
  assert.equal(result.document_state === "ORPHANED", result.owner_id === null);
});

test("Concurrent workspace restore/deletion never deletes a restored workspace", async () => {
  const ws = await workspace(); await workspaces.trashWorkspaceForUser(editor, ws);
  const results = await Promise.allSettled([workspaces.restoreWorkspaceForUser(editor, ws), workspaces.permanentlyDeleteWorkspaceForUser(editor, ws)]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
});

test("Concurrent adoption has one winner; expiry cleanup cannot delete adopted content", async () => {
  const { id, ws } = await orphan();
  const results = await Promise.allSettled([docs.adoptOrphanedDocumentForUser(editor, id, ws), docs.adoptOrphanedDocumentForUser(editor, id, ws)]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  await docs.cleanupExpiredOrphanedDocuments();
  assert.equal((await row(id)).document_state, "ACTIVE");
});

test("Orphan classification is idempotent; cleanup uses orphaned_at and seven-day boundary", async () => {
  const { id } = await orphan(); const original = (await row(id)).orphaned_at;
  await docs.applyOwnerlessLifecycle(id); assert.deepEqual((await row(id)).orphaned_at, original);
  await pool.query("UPDATE documents SET updated_at=clock_timestamp()-INTERVAL '8 days' WHERE id=$1", [id]);
  await docs.cleanupExpiredOrphanedDocuments(); assert.ok(await row(id));
  await pool.query("UPDATE documents SET orphaned_at=clock_timestamp()-INTERVAL '7 days' WHERE id=$1", [id]);
  const result = await docs.cleanupExpiredOrphanedDocuments(); assert.ok(result.deletedIds.includes(id)); assert.equal(await row(id), undefined);
});

test("Persistence rejects actorless/stale authorization and permits current trashed-workspace editors", async () => {
  const id = await document(), ws = await workspace(); await associate(ws, id);
  await auth.grantDocumentPermission(owner.id, id, viewer.id, "EDITOR");
  await docs.trashDocumentForUser(owner, id);
  assert.equal((await persistCollaborationState(id, content("stale"))).ok, false);
  assert.equal((await persistCollaborationState(id, content("stale"), undefined, viewer.id)).ok, false);
  assert.equal((await persistCollaborationState(id, content("valid"), undefined, editor.id)).ok, true);
  assert.deepEqual((await row(id)).content, content("valid"));
});

test("Realtime owner trash preserves workspace editing, ejects revoked recipients and denies stale updates", async () => {
  const id = await document(), ws = await workspace(); await associate(ws, id);
  await auth.grantDocumentPermission(owner.id, id, viewer.id, "EDITOR");
  const editorSocket = await socket(editor), revokedSocket = await socket(viewer), ownerSocket = await socket(owner);
  const seed = await join(editorSocket, id); await join(revokedSocket, id); await join(ownerSocket, id);
  await docs.trashDocumentForUser(owner, id);
  const clientDoc = new Y.Doc(); Y.applyUpdate(clientDoc, Buffer.from(seed.crdt, "base64"));
  clientDoc.getXmlFragment("prosemirror").get(0).get(0).insert(0, "workspace ");
  const update = Buffer.from(Y.encodeStateAsUpdate(clientDoc)).toString("base64");
  const revokedContent = [];
  revokedSocket.on("document:update:accepted", (message) => revokedContent.push(message));
  const accepted = event(editorSocket, "document:update:accepted");
  editorSocket.emit("document:update", { documentId: id, update, epoch: seed.epoch, updateId: randomUUID() }); await accepted;
  assert.equal((await row(id)).content.content[0].content[0].text, "workspace original");
  assert.equal(realtime.realtimeSessionRegistry.getConnection(revokedSocket.id), null);
  const denied = event(ownerSocket, "collaboration:error");
  ownerSocket.emit("document:update", { documentId: id, update }); assert.equal((await denied).code, "FORBIDDEN");
  const revoked = event(revokedSocket, "collaboration:error");
  revokedSocket.emit("document:update", { documentId: id, update }); assert.equal((await revoked).code, "FORBIDDEN");
  assert.deepEqual(revokedContent, []);
  clientDoc.destroy();
});

test("HTTP routes enforce trash access and return lifecycle-consistent listing metadata", async () => {
  const id = await document(), ws = await workspace(); await associate(ws, id);
  await auth.grantDocumentPermission(owner.id, id, viewer.id, "EDITOR");
  const request = async (actor, path, method = "GET", body) => fetch(`${endpoint}/api/documents${path}`, {
    method, headers: { Authorization: `Bearer ${jwt.sign({}, process.env.JWT_SECRET, { subject: actor.id })}`,
      "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
  });
  assert.equal((await request(owner, `/${id}`, "DELETE")).status, 200);
  assert.equal((await request(editor, `/${id}`, "PATCH", { title: "HTTP workspace edit", content: content("http") })).status, 200);
  assert.equal((await request(owner, `/${id}`, "PATCH", { title: "Denied", content: content() })).status, 403);
  assert.equal((await request(viewer, `/${id}`)).status, 403);
  const listed = await (await request(owner, "")).json();
  assert.deepEqual(listed.documents.find((document) => document.id === id).access, { permission: "VIEWER", source: "OWNER" });
  assert.equal((await request(owner, `/${id}/restore`, "POST")).status, 200);
  assert.equal((await request(viewer, `/${id}`)).status, 403);
});

test("Workspace viewers cannot edit or manage associations, and owner workspace authority remains independent", async () => {
  const id = await document(), ws = await workspace(); await associate(ws, id);
  await workspaces.addWorkspaceMemberForUser(editor, ws, { userId: viewer.id, role: "VIEWER" });
  await workspaces.addWorkspaceMemberForUser(editor, ws, { userId: owner.id, role: "EDITOR" });
  await docs.trashDocumentForUser(owner, id);
  await reject(docs.updateDocumentForUser(viewer, id, { title: "Denied", content: content() }), 403);
  await reject(workspaces.removeWorkspaceDocumentForUser(viewer, ws, id), 403);
  await docs.updateDocumentForUser(owner, id, { title: "Workspace authority", content: content() });
  assert.deepEqual(await auth.resolveDocumentAccess(owner.id, id), { permission: "EDITOR", source: "WORKSPACE" });
});

test("Concurrent duplicate trash and grant/trash never retain revoked grants", async () => {
  const id = await document();
  const results = await Promise.allSettled([docs.trashDocumentForUser(owner, id), docs.trashDocumentForUser(owner, id),
    auth.grantDocumentPermission(owner.id, id, viewer.id, "EDITOR")]);
  assert.equal(results.slice(0, 2).filter((result) => result.status === "fulfilled").length, 1);
  assert.equal((await row(id)).document_state, "OWNER_TRASHED");
  assert.equal((await pool.query("SELECT id FROM document_permissions WHERE document_id=$1", [id])).rowCount, 0);
});

test("Concurrent personal removal/final association removal converges to ORPHANED", async () => {
  const id = await document(), ws = await workspace(); await associate(ws, id); await docs.trashDocumentForUser(owner, id);
  await Promise.all([docs.permanentlyRemoveDocumentForUser(owner, id), workspaces.removeWorkspaceDocumentForUser(editor, ws, id)]);
  assert.equal((await row(id)).document_state, "ORPHANED"); assert.equal((await row(id)).owner_id, null);
});

test("Concurrent cleanup/expired adoption cannot reactivate deleted or expired content", async () => {
  const { id, ws } = await orphan();
  await pool.query("UPDATE documents SET orphaned_at=clock_timestamp()-INTERVAL '7 days' WHERE id=$1", [id]);
  const [adoption, cleanup] = await Promise.allSettled([docs.adoptOrphanedDocumentForUser(editor, id, ws), docs.cleanupExpiredOrphanedDocuments()]);
  assert.equal(adoption.status, "rejected"); assert.equal(cleanup.status, "fulfilled"); assert.equal(await row(id), undefined);
});

test("Realtime workspace trash and role revocation deny existing sessions; orphan joins are denied", async () => {
  const id = await document(), ws = await workspace(); await associate(ws, id);
  await workspaces.addWorkspaceMemberForUser(editor, ws, { userId: viewer.id, role: "EDITOR" });
  const participant = await socket(viewer); await join(participant, id);
  await workspaces.updateWorkspaceMemberRoleForUser(editor, ws, viewer.id, { role: "VIEWER" });
  let denied = event(participant, "collaboration:error");
  participant.emit("document:update", { documentId: id, update: "AQ==" }); assert.equal((await denied).code, "FORBIDDEN");
  await workspaces.trashWorkspaceForUser(editor, ws);
  denied = event(participant, "collaboration:error");
  participant.emit("document:join", { documentId: id }); assert.equal((await denied).code, "FORBIDDEN");
  const orphaned = await orphan(); denied = event(participant, "collaboration:error");
  participant.emit("document:join", { documentId: orphaned.id }); assert.equal((await denied).code, "FORBIDDEN");
});

test("Failed live HTTP persistence leaves in-memory content and title unchanged", async () => {
  const id = await document(), participant = await socket(owner); await join(participant, id);
  await transaction(async (client) => {
    const failingClient = { query: (sql, args) => /^\s*UPDATE documents/.test(sql)
      ? Promise.reject(new Error("injected write failure")) : client.query(sql, args) };
    await assert.rejects(docs.updateDocumentForUser(owner, id, { title: "Failed", content: content("failed") }, failingClient), /injected write failure/);
  });
  assert.deepEqual(realtime.realtimeSessionRegistry.getLiveState(id), strictContent(content()));
  assert.equal(realtime.realtimeSessionRegistry.getDocumentTitle(id), "Lifecycle fixture");
  assert.deepEqual((await row(id)).content, content());
});

test("Live edits publish only after commit and rollback discards pending publication", async () => {
  const id = await document(), participant = await socket(owner); await join(participant, id);
  await assert.rejects(transaction(async (client) => {
    await docs.updateDocumentForUser(owner, id, { title: "Rolled back", content: content("rollback") }, client);
    assert.deepEqual(realtime.realtimeSessionRegistry.getLiveState(id), strictContent(content()));
    throw new Error("injected transaction rollback");
  }), /injected transaction rollback/);
  assert.deepEqual(realtime.realtimeSessionRegistry.getLiveState(id), strictContent(content()));
  assert.deepEqual((await row(id)).content, content());
  const resetRequired = event(participant, 'document:resync-required');
  await docs.updateDocumentForUser(owner, id, { title: "Committed", content: content("committed") });
  assert.equal((await resetRequired).code, 'HTTP_CONTENT_REPLACED');
  assert.equal(realtime.realtimeSessionRegistry.getLiveState(id), null);
  assert.deepEqual((await row(id)).content, strictContent(content("committed")));
  assert.deepEqual((await join(participant, id)).state, strictContent(content('committed')));
});

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const clientDocument = (seed) => {
  const result = new Y.Doc();
  Y.applyUpdate(result, Buffer.from(seed.crdt, "base64"));
  return result;
};
const sendUpdate = async (participant, id, seed, update, response = "document:update:accepted", updateId = randomUUID()) => {
  const received = event(participant, response);
  participant.emit("document:update", { documentId: id, epoch: seed.epoch, updateId,
    update: Buffer.from(update).toString("base64") });
  return received;
};

test("LC-D11 attaches only for source owner/effective EDITOR and destination manager", async () => {
  const id = await document(), first = await workspace(), second = await workspace();
  await workspaces.addWorkspaceMemberForUser(editor, first, { userId: owner.id, role: "EDITOR" });
  await associate(first, id, owner);
  await associate(second, id, editor);
  const viewerWorkspace = await workspace(viewer), outsiderWorkspace = await workspace(outsider);
  await auth.grantDocumentPermission(owner.id, id, viewer.id, "VIEWER");
  await reject(associate(viewerWorkspace, id, viewer), 403);
  await reject(associate(outsiderWorkspace, id, outsider), 403);
  const restricted = await workspace();
  await reject(associate(restricted, id, owner), 403); // source owner lacks destination authority
  await auth.updateDocumentPermission(owner.id, id, editor.id, "VIEWER");
  await reject(associate(restricted, id, editor), 403); // direct VIEWER outranks existing workspace EDITOR
  await docs.trashDocumentForUser(owner, id);
  await reject(associate(restricted, id, editor), 409);
});

test("LC-D11 revalidates source editing after queued permission revocation", async () => {
  const id = await document(), ws = await workspace(), entered = deferred(), release = deferred();
  const holder = transaction(async (client) => {
    await auth.revokeDocumentPermission(owner.id, id, editor.id, client);
    entered.resolve(); await release.promise;
  });
  await entered.promise;
  const pending = associate(ws, id, editor);
  const rejected = reject(pending, 403);
  release.resolve(); await holder; await rejected;
  assert.equal((await pool.query("SELECT id FROM workspace_documents WHERE workspace_id=$1 AND document_id=$2", [ws, id])).rowCount, 0);
});

test("One socket switches documents, clears every room, and unregistered recipients receive no content", async () => {
  const first = await document(), second = await document();
  await auth.grantDocumentPermission(owner.id, first, viewer.id, "EDITOR");
  await auth.grantDocumentPermission(owner.id, second, viewer.id, "EDITOR");
  const reader = await socket(viewer); await join(reader, first); await join(reader, second);
  const serverSocket = transport.io.sockets.sockets.get(reader.id);
  assert.equal(serverSocket.rooms.has(`doc:${first}`), false);
  assert.equal(serverSocket.rooms.has(`doc:${second}`), true);
  assert.equal(realtime.realtimeSessionRegistry.getConnection(reader.id).documentId, second);
  await join(reader, second); // repeated join must not duplicate membership
  assert.equal(realtime.realtimeSessionRegistry.connectionsIn(second), 1);
  const left = event(reader, "document:left"); reader.emit("document:leave"); await left;
  assert.equal([...serverSocket.rooms].some((room) => room.startsWith("doc:")), false);
  assert.equal(realtime.realtimeSessionRegistry.getConnection(reader.id), null);
  await serverSocket.join(`doc:${second}`); // simulate an inherited, unregistered room
  await auth.revokeDocumentPermission(owner.id, second, viewer.id);
  const received = []; reader.on("document:update:accepted", (message) => received.push(message));
  const publisher = await socket(editor), seed = await join(publisher, second), y = clientDocument(seed);
  y.getXmlFragment("prosemirror").get(0).get(0).insert(0, "authorized ");
  await sendUpdate(publisher, second, seed, Y.encodeStateAsUpdate(y));
  const denied = event(reader, "collaboration:error"); reader.emit("document:join", { documentId: second }); await denied;
  assert.deepEqual(received, []); assert.equal(serverSocket.rooms.has(`doc:${second}`), false);
  y.destroy();
});

test("Workspace membership removal blocks existing sockets from receiving content", async () => {
  const id = await document(), ws = await workspace(); await associate(ws, id);
  await workspaces.addWorkspaceMemberForUser(editor, ws, { userId: viewer.id, role: "EDITOR" });
  const reader = await socket(viewer); await join(reader, id);
  const received = []; reader.on("document:update:accepted", (message) => received.push(message));
  await workspaces.removeWorkspaceMemberForUser(editor, ws, viewer.id);
  const publisher = await socket(editor), seed = await join(publisher, id), y = clientDocument(seed);
  y.getXmlFragment("prosemirror").get(0).get(0).insert(0, "member removed ");
  await sendUpdate(publisher, id, seed, Y.encodeStateAsUpdate(y));
  const denied = event(reader, "collaboration:error"); reader.emit("document:join", { documentId: id }); await denied;
  assert.deepEqual(received, []); assert.equal(realtime.realtimeSessionRegistry.getConnection(reader.id), null);
  y.destroy();
});

test("Post-commit publication failure reports committed state and reconnects to durable content", async () => {
  const id = await document(), publisher = await socket(editor), seed = await join(publisher, id), y = clientDocument(seed);
  const errors = [], accepted = [];
  publisher.on("collaboration:error", (message) => errors.push(message));
  publisher.on("document:update:accepted", (message) => accepted.push(message));
  y.getXmlFragment("prosemirror").get(0).get(0).insert(0, "durable ");
  failNextPublish = true;
  const response = await sendUpdate(publisher, id, seed, Y.encodeStateAsUpdate(y), "document:resync-required");
  assert.equal(response.code, "PUBLICATION_FAILED"); assert.equal(response.committed, true);
  assert.equal((await row(id)).content.content[0].content[0].text, "durable original");
  const reset = await join(publisher, id);
  assert.equal(reset.reset, true); assert.notEqual(reset.epoch, seed.epoch);
  assert.equal(reset.state.content[0].content[0].text, "durable original");
  assert.deepEqual(errors, []); assert.deepEqual(accepted, []);
  y.destroy();
});

test("Failed Yjs persistence rejects dependent updates until the predecessor is retried", async () => {
  const id = await document(), publisher = await socket(editor), seed = await join(publisher, id), y = clientDocument(seed);
  const accepted = []; publisher.on("document:update:accepted", (message) => accepted.push(message));
  let vector = Y.encodeStateVector(y);
  y.getXmlFragment("prosemirror").get(0).get(0).insert(0, "one ");
  const first = Y.encodeStateAsUpdate(y, vector); vector = Y.encodeStateVector(y);
  y.getXmlFragment("prosemirror").get(0).get(0).insert(0, "two ");
  const second = Y.encodeStateAsUpdate(y, vector);
  failNextPersist = true;
  const failed = await sendUpdate(publisher, id, seed, first, "document:resync-required");
  assert.equal(failed.committed, false); assert.equal(failed.code, "PERSISTENCE_FAILED");
  const dependent = await sendUpdate(publisher, id, seed, second, "document:resync-required");
  assert.equal(dependent.committed, false); assert.equal(dependent.code, "MISSING_DEPENDENCIES");
  assert.deepEqual(accepted, []); assert.deepEqual((await row(id)).content, content());
  assert.deepEqual(realtime.realtimeSessionRegistry.getLiveState(id), strictContent(content()));
  assert.equal((await sendUpdate(publisher, id, seed, first)).committed, true);
  assert.equal((await row(id)).content.content[0].content[0].text, "one original");
  await sendUpdate(publisher, id, seed, second);
  assert.equal((await row(id)).content.content[0].content[0].text, "two one original");
  assert.equal(accepted.length, 2); y.destroy();
});

test("Reconnect supplies a reset epoch and rejects stale-session Yjs replay", async () => {
  const id = await document(), publisher = await socket(editor), old = await join(publisher, id), y = clientDocument(old);
  y.getXmlFragment("prosemirror").get(0).get(0).insert(0, "saved ");
  await sendUpdate(publisher, id, old, Y.encodeStateAsUpdate(y));
  const left = event(publisher, "document:left"); publisher.emit("document:leave"); await left;
  const reset = await join(publisher, id);
  assert.equal(reset.protocolVersion, 2); assert.equal(reset.reset, true); assert.notEqual(reset.epoch, old.epoch);
  assert.equal(reset.state.content[0].content[0].text, "saved original");
  const before = (await row(id)).updated_at;
  const rejected = await sendUpdate(publisher, id, old, Y.encodeStateAsUpdate(y), "document:resync-required");
  assert.equal(rejected.code, "SESSION_EPOCH_MISMATCH"); assert.equal(rejected.committed, false);
  assert.deepEqual((await row(id)).updated_at, before);
  const fresh = clientDocument(reset); fresh.getXmlFragment("prosemirror").get(0).get(0).insert(0, "fresh ");
  await sendUpdate(publisher, id, reset, Y.encodeStateAsUpdate(fresh));
  assert.equal((await row(id)).content.content[0].content[0].text, "fresh saved original");
  y.destroy(); fresh.destroy();
});

test("Lock acquisition times out, releases its connection and allows subsequent work", async () => {
  const blocker = await pool.connect();
  try {
    await blocker.query("SELECT pg_advisory_lock(643, 1)");
    await assert.rejects(transaction((client) => client.query("SELECT 1"), undefined,
      { lockTimeoutMs: 50, transactionTimeoutMs: 1500 }), { code: "TRANSACTION_TIMEOUT" });
  } finally {
    await blocker.query("SELECT pg_advisory_unlock(643, 1)"); blocker.release();
  }
  assert.equal((await transaction((client) => client.query("SELECT 1 AS value"))).rows[0].value, 1);
  assert.equal(pool.waitingCount, 0); assert.equal(pool.idleCount, pool.totalCount);
});

test("Transaction deadline terminates SQL waits and prevents late writes", async () => {
  await assert.rejects(transaction((client) => client.query("SELECT pg_sleep(0.3)"), undefined,
    { lockTimeoutMs: 50, transactionTimeoutMs: 75 }), { code: "TRANSACTION_TIMEOUT" });
  const idleFinished = deferred();
  await assert.rejects(transaction(async (client) => {
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '25ms'");
    await new Promise((resolve) => setTimeout(resolve, 75));
    try { await client.query("SELECT 1"); } finally { idleFinished.resolve(); }
  }, undefined, { lockTimeoutMs: 50, transactionTimeoutMs: 500 }), { code: "TRANSACTION_TIMEOUT" });
  await idleFinished.promise;
  const id = await document(), finished = deferred();
  await assert.rejects(transaction(async (client) => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    try { await client.query("UPDATE documents SET title='late write' WHERE id=$1", [id]); }
    finally { finished.resolve(); }
  }, undefined, { lockTimeoutMs: 50, transactionTimeoutMs: 50 }), { code: "TRANSACTION_TIMEOUT" });
  await finished.promise;
  assert.equal((await row(id)).title, "Lifecycle fixture");
  await transaction((client) => client.query("SELECT 1"));
  assert.equal(pool.waitingCount, 0); assert.equal(pool.idleCount, pool.totalCount);
});

test("Nested transactions and post-commit nesting cannot wait on their own lock", async () => {
  await transaction(async (client) => {
    await assert.rejects(transaction(() => {}), /Nested transactions require/);
    await transaction((same) => same.query("SELECT 1"), client);
  });
  let recovered = false;
  await assert.rejects(transaction(async (client) => {
    afterCommit(client, () => transaction(() => {}), () => { recovered = true; });
  }), (error) => error.code === "PUBLICATION_FAILED" && error.committed === true);
  assert.equal(recovered, true);
  await transaction((client) => client.query("SELECT 1"));
});

test("Post-commit effect deadline preserves the committed outcome and releases the lock", async () => {
  const id = await document(), finished = deferred(); let recovered = false;
  await assert.rejects(transaction(async (client) => {
    await client.query("UPDATE documents SET title='durable before timeout' WHERE id=$1", [id]);
    afterCommit(client, async () => {
      await new Promise((resolve) => setTimeout(resolve, 150)); finished.resolve();
    }, () => { recovered = true; });
  }, undefined, { lockTimeoutMs: 50, transactionTimeoutMs: 100 }),
  (error) => error.code === "PUBLICATION_FAILED" && error.committed === true);
  assert.equal(recovered, true); assert.equal((await row(id)).title, "durable before timeout");
  await transaction((client) => client.query("SELECT 1")); await finished.promise;
});

test("Workspace PATCH revalidates after queued trash and ownership transfer", async () => {
  const ws = await workspace();
  let entered = deferred(), release = deferred();
  let holder = transaction(async (client) => {
    await workspaces.trashWorkspaceForUser(editor, ws, client); entered.resolve(); await release.promise;
  });
  await entered.promise;
  let pending = reject(workspaces.updateWorkspaceForUser(editor, ws, { name: "invalid trash patch" }), 403);
  release.resolve(); await holder; await pending;
  assert.equal((await pool.query("SELECT name FROM workspaces WHERE id=$1", [ws])).rows[0].name, "Lifecycle fixture");
  await workspaces.restoreWorkspaceForUser(editor, ws);
  await workspaces.addWorkspaceMemberForUser(editor, ws, { userId: viewer.id, role: "EDITOR" });
  entered = deferred(); release = deferred();
  holder = transaction(async (client) => {
    await workspaces.transferWorkspaceOwnershipForUser(editor, ws, { userId: viewer.id }, client);
    entered.resolve(); await release.promise;
  });
  await entered.promise;
  pending = reject(workspaces.updateWorkspaceForUser(editor, ws, { name: "invalid former-owner patch" }), 403);
  release.resolve(); await holder; await pending;
  assert.equal((await pool.query("SELECT name FROM workspaces WHERE id=$1", [ws])).rows[0].name, "Lifecycle fixture");
  await workspaces.updateWorkspaceForUser(viewer, ws, { name: "current owner patch" });
  assert.equal((await pool.query("SELECT name FROM workspaces WHERE id=$1", [ws])).rows[0].name, "current owner patch");
});

test("Database safety rejects target/identity mismatches and every pre-existing orphan", async () => {
  const valid = "postgres://lifecycle_test_user@localhost:5432/god_of_notes_lifecycle_test";
  assertLifecycleTestTarget(valid);
  for (const invalid of [valid.replace("localhost", "example.invalid"), valid.replace("5432", "5433"),
    valid.replace("lifecycle_test_user", "other_user"), valid.replace("god_of_notes_lifecycle_test", "other_database"),
    `${valid}?host=example.invalid`]) assert.throws(() => assertLifecycleTestTarget(invalid));
  const identity = { database: "god_of_notes_lifecycle_test", role: "lifecycle_test_user", address: "::1", port: 5432 };
  for (const replacement of [{ database: "other_database" }, { role: "other_user" }, { address: "192.0.2.1" }, { port: 5433 }]) {
    await assert.rejects(verifyLifecycleTestIdentity({ query: async () => ({ rows: [{ ...identity, ...replacement }] }) }));
  }
  await assert.rejects(assertNoPreexistingOrphans({ query: async (sql) => {
    assert.equal(sql.includes("orphaned_at"), false); // future expiry must also block suite startup
    return { rows: [{ id: randomUUID() }] };
  } }), /pre-existing orphan records/);
});


test('Realtime cookie authentication requires the configured browser Origin; explicit tokens remain supported', async () => {
  const id = await document();
  const token = jwt.sign({}, process.env.JWT_SECRET, { subject: owner.id, expiresIn: '5m' });
  const cookieSocket = connectSocket(endpoint, { transports: ['websocket'], extraHeaders: { Origin: testOrigin, Cookie: `access_token=${token}` }, reconnection: false });
  sockets.push(cookieSocket);
  await event(cookieSocket, 'connect');
  assert.equal((await join(cookieSocket, id)).protocolVersion, 2);
  for (const headers of [{ Cookie: `access_token=${token}` }, { Origin: 'https://hostile.invalid', Cookie: `access_token=${token}` }, { Origin: 'https://hostile.invalid' }]) {
    const denied = connectSocket(endpoint, { transports: ['websocket'], extraHeaders: headers, auth: { token }, reconnection: false });
    sockets.push(denied);
    await event(denied, 'connect_error');
    assert.equal(denied.connected, false);
  }
  const fallback = await socket(owner);
  assert.equal((await join(fallback, id)).protocolVersion, 2);
});

test('Rich document reconstruction and persistence retain nested marks, attributes and images', async () => {
  const id = await document();
  const rich = { type: 'doc', content: [{ type: 'orderedList', attrs: { order: 4 }, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'formatted', marks: [{ type: 'bold' }, { type: 'underline' }] }, { type: 'hardBreak' }, { type: 'image', attrs: { src: '/image.png', alt: 'retained', title: 'Image' } }] }] }] }] };
  await docs.updateDocumentForUser(owner, id, { title: 'Rich', content: rich });
  const publisher = await socket(owner), seed = await join(publisher, id), y = clientDocument(seed);
  assert.deepEqual(seed.state, strictContent(rich));
  const text = y.getXmlFragment('prosemirror').get(0).get(0).get(0).get(0);
  text.insert(0, 'new ');
  await sendUpdate(publisher, id, seed, Y.encodeStateAsUpdate(y));
  const persisted = (await row(id)).content;
  assert.equal(persisted.content[0].attrs.order, 4);
  assert.deepEqual(persisted.content[0].content[0].content[0].content.at(-1).attrs, { src: '/image.png', alt: 'retained', title: 'Image' });
  const formatted = persisted.content[0].content[0].content[0].content.find(node => node.text === 'formatted');
  assert.deepEqual(formatted.marks, [{ type: 'strong' }, { type: 'underline' }]);
  y.destroy();
});

test('Unsupported stored content fails closed without a database rewrite', async () => {
  const id = await document(), unknown = { type: 'doc', content: [{ type: 'foreign', secret: 'keep' }] };
  await docs.updateDocumentForUser(owner, id, { title: 'Unknown', content: unknown });
  const client = await socket(owner), denied = event(client, 'collaboration:error');
  client.emit('document:join', { documentId: id });
  assert.equal((await denied).code, 'INTERNAL_SERVER_ERROR');
  assert.deepEqual((await row(id)).content, unknown);
});

test('Title-only saves preserve concurrently committed collaboration content and epoch', async () => {
  const id = await document(), client = await socket(owner), seed = await join(client, id), y = clientDocument(seed);
  y.getXmlFragment('prosemirror').get(0).get(0).insert(0, 'concurrent ');
  await sendUpdate(client, id, seed, Y.encodeStateAsUpdate(y));
  await docs.updateDocumentForUser(owner, id, { title: 'Renamed', expectedTitle: 'Lifecycle fixture', titleOnly: true, content: content('stale browser body') });
  assert.equal((await row(id)).title, 'Renamed');
  assert.equal((await row(id)).content.content[0].content[0].text, 'concurrent original');
  assert.equal(realtime.realtimeSessionRegistry.getSession(id).epoch, seed.epoch);
  y.destroy();
});


test('Frontend V2 adapter integrates real cookie sockets, failed persistence retry and committed publication recovery', async () => {
  const { CollaborationSession } = await import('../../../../frontend/src/lib/collab/session.js');
  const id = await document(), token = jwt.sign({}, process.env.JWT_SECRET, { subject: owner.id, expiresIn: '5m' });
  const client = connectSocket(endpoint, { transports: ['websocket'], extraHeaders: { Origin: testOrigin, Cookie: `access_token=${token}` }, reconnection: false, autoConnect: false });
  sockets.push(client);
  const session = new CollaborationSession({ socket: client, documentId: id, userId: owner.id, onChange: () => {} });
  try {
    const synchronized = event(client, 'document:synced'); session.start(); await synchronized;
    let accepted = event(client, 'document:update:accepted');
    session.state.ydoc.getXmlFragment('prosemirror').get(0).get(0).insert(0, 'browser ');
    await accepted;
    assert.equal(session.state.phase, 'saved'); assert.equal(session.pending.length, 0);
    assert.equal((await row(id)).content.content[0].content[0].text, 'browser original');
    failNextPersist = true;
    const rejected = event(client, 'document:resync-required');
    session.state.ydoc.getXmlFragment('prosemirror').get(0).get(0).insert(0, 'retried ');
    assert.equal((await rejected).committed, false);
    assert.equal(session.state.outcome, 'retryable'); assert.equal(session.pending.length, 1);
    accepted = event(client, 'document:update:accepted'); session.retry(); await accepted;
    assert.equal(session.state.phase, 'saved');
    failNextPublish = true;
    const publication = event(client, 'document:resync-required'), reset = event(client, 'document:synced'), epoch = session.state.epoch;
    session.state.ydoc.getXmlFragment('prosemirror').get(0).get(0).insert(0, 'durable ');
    assert.equal((await publication).committed, true); await reset;
    assert.notEqual(session.state.epoch, epoch); assert.equal(session.state.phase, 'saved'); assert.equal(session.pending.length, 0);
    assert.equal((await row(id)).content.content[0].content[0].text, 'durable retried browser original');
  } finally { session.stop(); }
});

test('Invalid collaborative content is rejected without persistence or a success acknowledgement', async () => {
  const id = await document(), client = await socket(owner), seed = await join(client, id), y = clientDocument(seed);
  // An unsupported shared root is rejected even when its binary update is valid.
  y.getMap('foreign').set('value', 'must not persist');
  const before = await row(id), rejected = await sendUpdate(client, id, seed, Y.encodeStateAsUpdate(y), 'document:resync-required');
  assert.equal(rejected.code, 'INVALID_CONTENT'); assert.equal(rejected.committed, false);
  assert.deepEqual((await row(id)).content, before.content); assert.deepEqual((await row(id)).updated_at, before.updated_at);
  y.destroy();
});


test('Title-only HTTP saves do not allocate an idle realtime session or replace body content', async () => {
  const id = await document(), before = await row(id);
  const response = await fetch(`${endpoint}/api/documents/${id}`, { method: 'PATCH', headers: {
    'Content-Type': 'application/json', Authorization: `Bearer ${jwt.sign({}, process.env.JWT_SECRET, { subject: owner.id, expiresIn: '5m' })}`,
  }, body: JSON.stringify({ title: 'Title only', expectedTitle: before.title, titleOnly: true }) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).document.title, 'Title only');
  assert.deepEqual((await row(id)).content, before.content);
  assert.equal(realtime.realtimeSessionRegistry.getSession(id), null);
});

test('Title CAS serializes competing renames and returns current authorized metadata', async () => {
  const id = await document();
  const results = await Promise.allSettled(['One', 'Two'].map(title => docs.updateDocumentForUser(owner, id, {
    title, titleOnly: true, expectedTitle: 'Lifecycle fixture',
  })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const error = results.find(r => r.status === 'rejected').reason;
  assert.equal(error.code, 'TITLE_CONFLICT');
  assert.equal(error.details.title, (await row(id)).title);
  assert.match(error.details.titleVersion, /^\d+:\d+$/);
  await reject(docs.updateDocumentForUser(owner, id, { title: 'Missing guard', titleOnly: true }), 400);
  await reject(docs.updateDocumentForUser(viewer, id, { title: 'Denied', titleOnly: true, expectedTitle: error.details.title }), 403);
});

test('Title metadata uses authorized recipients, preserves epoch and survives stale body title state', async () => {
  const id = await document(); await auth.grantDocumentPermission(owner.id, id, viewer.id, 'VIEWER');
  const writer = await socket(owner), reader = await socket(viewer), revoked = await socket(editor);
  const seed = await join(writer, id); const viewSeed = await join(reader, id); await join(revoked, id);
  assert.equal(seed.titleMetadata.title, 'Lifecycle fixture');
  assert.match(viewSeed.titleMetadata.titleVersion, /^\d+:\d+$/);
  let leaked = false; revoked.on('document:title', () => { leaked = true });
  await auth.revokeDocumentPermission(owner.id, id, editor.id);
  const received = event(reader, 'document:title');
  const updated = await docs.updateDocumentForUser(owner, id, { title: '  Committed  ', expectedTitle: 'Lifecycle fixture', titleOnly: true });
  assert.equal((await received).title, 'Committed');
  assert.equal(updated.document.title, 'Committed');
  assert.equal(leaked, false);
  assert.equal(realtime.realtimeSessionRegistry.getSession(id).epoch, seed.epoch);
  await persistCollaborationState(id, { ...content('new body'), title: 'stale cached title' }, undefined, owner.id);
  assert.equal((await row(id)).title, 'Committed');
  assert.equal((await row(id)).content.blocks[0].text, 'new body');
  const fresh = await docs.getDocumentForUser(owner, id);
  assert.ok(BigInt(fresh.document.titleVersion.split(':')[0]) > BigInt(updated.document.titleVersion.split(':')[0]));
});

test('Rolled-back titles never publish; nested title writes have ordered metadata', async () => {
  const id = await document(), writer = await socket(owner); await join(writer, id);
  let publications = []; writer.on('document:title', p => publications.push(p));
  await assert.rejects(transaction(async client => {
    await docs.updateDocumentForUser(owner, id, { title: 'Rolled back', expectedTitle: 'Lifecycle fixture', titleOnly: true }, client);
    throw new Error('rollback title');
  }));
  assert.equal((await row(id)).title, 'Lifecycle fixture'); assert.equal(publications.length, 0);
  const last = event(writer, 'document:title');
  const versions = await transaction(async client => {
    const a = await docs.updateDocumentForUser(owner, id, { title: 'First', expectedTitle: 'Lifecycle fixture', titleOnly: true }, client);
    const b = await docs.updateDocumentForUser(owner, id, { title: 'Final', expectedTitle: 'First', titleOnly: true }, client);
    return [a.document.titleVersion, b.document.titleVersion];
  });
  await last;
  assert.equal(versions[0].split(':')[0], versions[1].split(':')[0]);
  assert.ok(Number(versions[1].split(':')[1]) > Number(versions[0].split(':')[1]));
  assert.equal((await row(id)).title, 'Final');
});
