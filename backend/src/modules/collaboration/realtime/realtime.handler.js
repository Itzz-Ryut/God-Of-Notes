import withTransaction, { afterCommit } from "../../../database/transaction.js";
import { Server as SocketIOServer } from "socket.io";

import { verifyRealtimeToken, realtimeToken, isAllowedRealtimeOrigin } from "./realtime.auth.js";
import { realtimeSessionRegistry, buildRoomId } from "./realtime.session.js";
import {
  realtimePresenceRegistry,
  validateCursorPayload,
} from "./realtime.presence.js";
import {
  canJoinCollaborationSession,
  authorizeCollaborationEdit,
  resolveCollaborationAccess,
  COLLABORATION_ACCESS,
} from "../collaboration.authorization.js";
import {
  createCrdtDocument,
  extractSnapshot,
  applyCrdtUpdate,
  encodeFullState,
  cloneCrdtDocument,
  MAX_UPDATE_BYTES,
} from "../collaboration.crdt.js";
import { persistCollaborationState } from "../collaboration.persistence.js";
import { findDocumentById } from "../../documents/documents.repository.js";
import { documentTitleMetadata } from '../../documents/documents.title.js';

import ERROR_CODES from "../../../errors/errorCodes.js";

const COLLABORATION_EVENTS = Object.freeze({
  JOIN: "document:join",
  LEAVE: "document:leave",
  JOINED: "document:joined",
  LEFT: "document:left",
  SYNC: "document:synced",
  TITLE: "document:title",
  UPDATE: "document:update",
  UPDATE_ACCEPTED: "document:update:accepted",
  ERROR: "collaboration:error",
  RESYNC_REQUIRED: "document:resync-required",
  // 19.8 — ephemeral presence / cursor layer
  PRESENCE_SYNC: "presence:sync",
  PRESENCE_JOINED: "presence:joined",
  PRESENCE_LEFT: "presence:left",
  CURSOR_UPDATE: "cursor:update",
  CURSOR_UPDATED: "cursor:updated",
});

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const isValidDocumentId = (value) =>
  typeof value === "string" && UUID_PATTERN.test(value);

const emitError = (socket, code, message) => {
  socket.emit(COLLABORATION_EVENTS.ERROR, { code, message });
};

// ================================================================
// 19.8 — Ephemeral presence lifecycle helpers.
//
// Presence is registered ONLY after a successful 19.3 join (joining a
// room never grants access — it is an OUTPUT of authorization). All
// identity/permission fields come from the server-derived actor and
// the existing resolver; client-supplied values are never read.
// Presence/cursor events NEVER touch the CRDT, the live state, the
// persistence generation, or documents.content.
// ================================================================

const registerPresence = (io, socket, { documentId, roomId, actor, authn }) => {
  // Identity/permission are SERVER-DERIVED: actor fields come from the
  // JWT+DB handshake actor, permission from the 19.3 effective resolver.
  const { isNew } = realtimePresenceRegistry.addConnection(documentId, {
    userId: actor.userId,
    username: actor.username,
    identityColor: actor.identityColor,
    permission: authn.permission,
  });

  // Full current presence to the joining socket (includes self).
  socket.emit(COLLABORATION_EVENTS.PRESENCE_SYNC, {
    documentId,
    participants: realtimePresenceRegistry.getParticipants(documentId),
  });

  // A user with multiple connections is ONE visible participant: the
  // joined broadcast happens only for their first connection.
  if (isNew) {
    const participant = realtimePresenceRegistry
      .getParticipants(documentId)
      .find((p) => p.userId === actor.userId);
    socket.to(roomId).emit(COLLABORATION_EVENTS.PRESENCE_JOINED, {
      documentId,
      participant,
    });
  }
};

const removePresenceForConnection = (io, connection) => {
  if (!connection) return;
  const result = realtimePresenceRegistry.removeConnection(
    connection.documentId,
    connection.userId,
  );
  if (result.userGone) {
    io.to(buildRoomId(connection.documentId)).emit(
      COLLABORATION_EVENTS.PRESENCE_LEFT,
      {
        documentId: connection.documentId,
        userId: connection.userId,
      },
    );
  }
};

const toCapability = (access) =>
  access === COLLABORATION_ACCESS.EDIT ? "EDIT" : "VIEW";

const claimedCapability = (payload) =>
  payload?.capability === "EDIT" || payload?.capability === "VIEW"
    ? payload.capability
    : null;

const toBase64 = (bytes) =>
  Buffer.from(bytes, bytes.byteOffset, bytes.byteLength).toString("base64");

const decodeUpdate = (value) => {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (typeof value === "string" && value.length > 0) {
    try {
      return new Uint8Array(Buffer.from(value, "base64"));
    } catch {
      return null;
    }
  }
  return null;
};

const finalizeSessionIfIdle = (documentId) => {
  const session = realtimeSessionRegistry.getSession(documentId);
  if (session && session.connections.size === 0) {
    realtimeSessionRegistry.destroySession(documentId);
    realtimePresenceRegistry.clearDocument(documentId);
  }
};

const activeTransports = new Set();
const invalidateDocumentSession = (documentId, details = {}) => {
  // Metadata only: no content is sent during recovery without fresh authorization.
  for (const io of activeTransports) {
    for (const socket of io.sockets.sockets.values()) {
      if (socket.rooms.has(buildRoomId(documentId)) ||
          realtimeSessionRegistry.getConnection(socket.id)?.documentId === documentId) {
        socket.leave(buildRoomId(documentId));
        socket.emit(COLLABORATION_EVENTS.RESYNC_REQUIRED, {
          documentId, code: "PUBLICATION_FAILED", committed: true,
          resyncRequired: true, ...details,
        });
      }
    }
  }
  realtimeSessionRegistry.destroySession(documentId);
  realtimePresenceRegistry.clearDocument(documentId);
};

const detachSocket = async (io, socket, keepDocumentId) => {
  const connection = realtimeSessionRegistry.getConnection(socket.id);
  realtimeSessionRegistry.removeConnection(socket.id);
  // Repair even legacy/unregistered room memberships.
  for (const room of [...socket.rooms]) {
    if (typeof room === "string" && room.startsWith("doc:")) await socket.leave(room);
  }
  removePresenceForConnection(io, connection);
  if (connection && connection.documentId !== keepDocumentId) finalizeSessionIfIdle(connection.documentId);
  return connection?.documentId ?? null;
};

const requireResync = (socket, documentId, code, extra = {}) => {
  socket.emit(COLLABORATION_EVENTS.RESYNC_REQUIRED, {
    documentId, code, committed: false, resyncRequired: true, ...extra,
  });
};

const obtainAuthoritativeState = async (documentId, client) => {
  const existing = realtimeSessionRegistry.getLiveCrdt(documentId);
  if (existing) {
    return {
      state: realtimeSessionRegistry.getLiveState(documentId),
      crdt: existing,
      error: null,
    };
  }

  let document;
  try {
    document = await findDocumentById(documentId, client);
  } catch {
    return { state: null, crdt: null, error: "database read failure" };
  }

  if (!document) {
    return { state: null, crdt: null, error: "document not found" };
  }

  const created = createCrdtDocument(document.content);
  if (!created.ok) {
    return { state: null, crdt: null, error: "malformed persisted content" };
  }

  const seeded = realtimeSessionRegistry.initLiveCrdt(documentId, {
    crdt: created.doc,
    cache: extractSnapshot(created.doc),
  });
  realtimeSessionRegistry.setDocumentTitle(documentId, document.title);

  return { state: seeded.state, crdt: seeded.crdt, error: null };
};

// Inspect actual recipients, then send individually. Room membership and stale
// registry entries are never sufficient authority for content delivery.
const publishAuthorized = async (io, documentId, event, payload, client) => {
  const recipients = [];
  const room = buildRoomId(documentId);
  for (const socketId of [...(io.sockets.adapter.rooms.get(room) ?? [])]) {
    const socket = io.sockets.sockets.get(socketId);
    if (!socket) continue;
    const connection = realtimeSessionRegistry.getConnection(socketId);
    const registered = connection?.documentId === documentId &&
      connection.userId === socket.data.actor?.userId;
    const authz = registered
      ? await resolveCollaborationAccess(connection.userId, documentId, client) : null;
    if (!authz || authz.access === COLLABORATION_ACCESS.DENY) {
      await socket.leave(room);
      emitError(socket, ERROR_CODES.FORBIDDEN, "Document access was revoked. Recover any unsaved edits.");
      if (connection?.documentId === documentId) {
        realtimeSessionRegistry.removeConnection(socketId);
        removePresenceForConnection(io, connection);
      }
      continue;
    }
    recipients.push(socket);
  }
  for (const socket of recipients) socket.emit(event, payload);
};

const publishDocumentTitle = async (documentId, metadata, client) => {
  for (const io of activeTransports) {
    await publishAuthorized(io, documentId, COLLABORATION_EVENTS.TITLE, metadata, client);
  }
};

const attachRealtimeTransport = (httpServer, {
  persist = persistCollaborationState,
  publish = publishAuthorized,
} = {}) => {
  const io = new SocketIOServer(httpServer, {
    allowRequest: (request, done) => done(null, isAllowedRealtimeOrigin(request.headers.origin)),
    cors: {
      origin: (origin, done) => done(null, isAllowedRealtimeOrigin(origin)),
      credentials: true,
    },
  });

  activeTransports.add(io);
  const pending = new Set();
  const track = (promise) => {
    pending.add(promise);
    promise.finally(() => pending.delete(promise)).catch(() => {});
    return promise;
  };

  io.use(async (socket, next) => {
    try {
      const verified = await verifyRealtimeToken(realtimeToken(socket.handshake));
      if (!verified.ok) {
        return next(new Error(verified.code));
      }
      socket.data.actor = verified.actor;
      return next();
    } catch {
      return next(new Error(ERROR_CODES.INVALID_TOKEN));
    }
  });

  io.on("connection", (socket) => {
    const actor = socket.data.actor;

    socket.on(COLLABORATION_EVENTS.JOIN, async (payload) => track(withTransaction(async (client) => {
      const documentId = payload?.documentId;
      if (!isValidDocumentId(documentId)) {
        emitError(
          socket,
          ERROR_CODES.VALIDATION_ERROR,
          "A valid documentId is required",
        );
        return;
      }

      const authn = await canJoinCollaborationSession(actor.userId, documentId, client);

      if (!authn.joinAllowed) {
        emitError(
          socket,
          ERROR_CODES.FORBIDDEN,
          "You do not have access to this document",
        );
        return;
      }

      const capability = toCapability(authn.access);
      const claimed = claimedCapability(payload);
      if (claimed && claimed !== capability) {
        emitError(socket, ERROR_CODES.FORBIDDEN, "Spoofed capability rejected");
        return;
      }

      await detachSocket(io, socket, documentId);
      if (!socket.connected) return;
      const { state, crdt, error } = await obtainAuthoritativeState(documentId, client);
      if (error) {
        emitError(
          socket,
          ERROR_CODES.INTERNAL_SERVER_ERROR,
          "Document state is currently unavailable",
        );
        return;
      }

      const connectionId = socket.id;
      const document = await findDocumentById(documentId, client);
      const titleMetadata = await documentTitleMetadata(document, client);
      const { session } = realtimeSessionRegistry.addConnection(documentId, connectionId, {
        socketId: socket.id,
        userId: actor.userId,
        capability,
      });

      await socket.join(session.roomId);

      socket.emit(COLLABORATION_EVENTS.JOINED, {
        documentId,
        capability,
        access: authn.access,
      });

      socket.emit(COLLABORATION_EVENTS.SYNC, {
        documentId,
        state,
        crdt: toBase64(encodeFullState(crdt)),
        epoch: session.epoch,
        protocolVersion: 2,
        reset: true,
        titleMetadata,
      });

      // 19.8: presence is registered AFTER the join + state exposure
      // succeed (authorization already happened above). EPHEMERAL only.
      registerPresence(io, socket, {
        documentId,
        roomId: session.roomId,
        actor,
        authn,
      });
    }).catch((error) => emitError(socket, error.code ?? ERROR_CODES.INTERNAL_SERVER_ERROR, "Operation unavailable; retry"))));

    socket.on(COLLABORATION_EVENTS.UPDATE, async (payload) => track(withTransaction(async (client) => {
      const connection = realtimeSessionRegistry.getConnection(socket.id);
      if (!connection) {
        emitError(socket, ERROR_CODES.FORBIDDEN, "Join a document before editing");
        return;
      }

      const documentId = connection.documentId;
      if (payload?.documentId !== documentId) {
        emitError(socket, ERROR_CODES.FORBIDDEN, "Update rejected for this document");
        return;
      }

      const authz = await authorizeCollaborationEdit(actor.userId, documentId, client);

      if (!authz.editAllowed) {
        emitError(
          socket,
          ERROR_CODES.FORBIDDEN,
          "You do not have permission to edit this document",
        );
        return;
      }

      const session = realtimeSessionRegistry.getSession(documentId);
      if (payload?.epoch !== session?.epoch || typeof payload?.updateId !== "string" ||
          payload.updateId.length === 0 || payload.updateId.length > 128) {
        requireResync(socket, documentId, "SESSION_EPOCH_MISMATCH", { updateId: payload?.updateId });
        return;
      }

      const update = decodeUpdate(payload?.update);
      if (!update) {
        emitError(socket, ERROR_CODES.VALIDATION_ERROR, "A valid CRDT update is required");
        return;
      }
      if (update.length > MAX_UPDATE_BYTES) {
        emitError(socket, ERROR_CODES.VALIDATION_ERROR, "CRDT update exceeds size limit");
        return;
      }

      const liveCrdt = realtimeSessionRegistry.getLiveCrdt(documentId);
      if (!liveCrdt) {
        emitError(socket, ERROR_CODES.INTERNAL_SERVER_ERROR, "Document state is currently unavailable");
        return;
      }

      const staged = cloneCrdtDocument(liveCrdt);
      const applied = applyCrdtUpdate(staged, update);
      if (!applied.ok) {
        staged.destroy();
        if (applied.reason === "MISSING_DEPENDENCIES") {
          requireResync(socket, documentId, "MISSING_DEPENDENCIES", { updateId: payload.updateId });
        } else emitError(socket, ERROR_CODES.VALIDATION_ERROR, "Invalid CRDT update");
        return;
      }

      try {
        let snapshot;
        try { snapshot = extractSnapshot(staged); }
        catch {
          requireResync(socket, documentId, "INVALID_CONTENT", { updateId: payload.updateId });
          return;
        }
        const persisted = await persist(documentId, {
          ...snapshot,
          title: realtimeSessionRegistry.getDocumentTitle(documentId),
        }, client, actor.userId);
        if (!persisted.ok) throw new Error("Collaboration persistence rejected");
        afterCommit(client, async () => {
          applyCrdtUpdate(liveCrdt, update);
          realtimeSessionRegistry.replaceLiveState(documentId, snapshot);
          await publish(io, documentId, COLLABORATION_EVENTS.UPDATE_ACCEPTED, {
            documentId,
            update: toBase64(update),
            state: snapshot,
            epoch: session.epoch,
            updateId: payload.updateId,
            committed: true,
          }, client);
        }, (details) => invalidateDocumentSession(documentId, { updateId: payload.updateId, ...details }));
      } finally {
        staged.destroy();
      }

    }).catch((error) => requireResync(socket, payload?.documentId,
      error.code ?? "PERSISTENCE_FAILED", {
        updateId: payload?.updateId,
        committed: Object.hasOwn(error, "committed") ? error.committed : false,
      }))));

    // 19.8: cursor/selection updates. Ephemeral only — NEVER a CRDT
    // update, NEVER a persistence trigger. The client payload carries
    // coordinates only; userId/identityColor below are SERVER-DERIVED.
    // Authorization is re-resolved per the 19.3 contract (join never
    // grants; revoked access stops cursors too). VIEWERs may share
    // cursors (non-mutating); NO_ACCESS is denied.
    socket.on(COLLABORATION_EVENTS.CURSOR_UPDATE, async (payload) => track(withTransaction(async (client) => {
      const connection = realtimeSessionRegistry.getConnection(socket.id);
      if (!connection) {
        emitError(socket, ERROR_CODES.FORBIDDEN, "Join a document before sharing a cursor");
        return;
      }

      const documentId = connection.documentId;
      if (payload?.documentId !== documentId) {
        emitError(socket, ERROR_CODES.FORBIDDEN, "Cursor rejected for this document");
        return;
      }

      const authz = await resolveCollaborationAccess(actor.userId, documentId, client);
      if (authz.access === COLLABORATION_ACCESS.DENY) {
        emitError(socket, ERROR_CODES.FORBIDDEN, "You do not have access to this document");
        return;
      }

      const validated = validateCursorPayload(payload);
      if (!validated.ok) {
        emitError(
          socket,
          ERROR_CODES.VALIDATION_ERROR,
          "A valid cursorPosition/selectionRange is required",
        );
        return;
      }

      realtimePresenceRegistry.setCursor(documentId, connection.userId, validated.cursor);

      await publishAuthorized(io, documentId, COLLABORATION_EVENTS.CURSOR_UPDATED, {
        documentId,
        userId: connection.userId,
        identityColor: actor.identityColor,
        cursorPosition: validated.cursor.cursorPosition,
        selectionRange: validated.cursor.selectionRange,
      }, client);
    }).catch((error) => emitError(socket, error.code ?? ERROR_CODES.INTERNAL_SERVER_ERROR, "Operation unavailable; retry"))));

    socket.on(COLLABORATION_EVENTS.LEAVE, async () => track(withTransaction(async () => {
      const documentId = await detachSocket(io, socket);
      socket.emit(COLLABORATION_EVENTS.LEFT, { documentId });
    }).catch(() => socket.disconnect(true))));

    socket.on("disconnect", () => track(withTransaction(async () => {
      await detachSocket(io, socket);
    }).catch(() => {
      const connection = realtimeSessionRegistry.getConnection(socket.id);
      realtimeSessionRegistry.removeConnection(socket.id);
      removePresenceForConnection(io, connection);
      if (connection) finalizeSessionIfIdle(connection.documentId);
    })));

  });

  return {
    io,
    cleanup: async () => {
      await new Promise((resolve) => io.close(resolve));
      while (pending.size) await Promise.allSettled([...pending]);
      activeTransports.delete(io);
    },
  };
};

export {
  COLLABORATION_EVENTS,
  realtimeSessionRegistry,
  attachRealtimeTransport,
  invalidateDocumentSession,
  publishAuthorized,
  publishDocumentTitle,
};
