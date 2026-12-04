import { canEditDocument } from "../authorization/authorization.service.js";
import withTransaction from "../../database/transaction.js";
import {
  findDocumentByIdForUpdate,
  updateDocument,
} from "../documents/documents.repository.js";

import { strictContent } from '../../shared/prosemirrorSchema.js';

// Rich snapshots are canonical. Legacy flat blocks remain accepted at the
// boundary; conversion is validated before a session can write anything.
const CONTENT_VERSION = 2;
const validateContentSnapshot = (content) => {
  try { strictContent(content); return { valid: true, reason: null }; }
  catch (error) { return { valid: false, reason: error.message }; }
};
const initializeCollaborationState = (content) => {
  try { return { ok: true, reason: null, state: strictContent(content) }; }
  catch (error) { return { ok: false, reason: error.message, state: null }; }
};
const serializeCollaborationState = (state) => {
  try {
    // Accept a legacy caller without rewriting its representation. Realtime
    // extraction always supplies validated ProseMirror JSON instead.
    const { title: _title, ...content } = state;
    strictContent(content);
    return { ok: true, reason: null, content: structuredClone(content) };
  } catch (error) { return { ok: false, reason: error.message, content: null }; }
};

// Accepted edits are persisted in the same transaction as current actor
// authorization. OWNER_TRASHED permits workspace editors; ORPHANED denies all.
// Actorless delayed snapshots are refused so a revoked session cannot flush.
const persistCollaborationState = async (documentId, state, db, actorUserId) => {
  if (!db) {
    return withTransaction((client) =>
      persistCollaborationState(documentId, state, client, actorUserId),
    );
  }
  const document = await findDocumentByIdForUpdate(documentId, db);

  if (!document) {
    return { ok: false, reason: "DOCUMENT_NOT_FOUND" };
  }

  if (document.document_state === "ORPHANED") {
    return {
      ok: false,
      reason: `DOCUMENT_NOT_ACTIVE (${document.document_state})`,
    };
  }

  if (!actorUserId || !(await canEditDocument(actorUserId, documentId, db))) {
    return { ok: false, reason: "EDIT_AUTHORIZATION_REQUIRED" };
  }

  const serialized = serializeCollaborationState(state);
  if (!serialized.ok) {
    return { ok: false, reason: `INVALID_STATE: ${serialized.reason}` };
  }

  // Reuse the existing update primitive; title is never changed by
  // collaboration persistence, so the current title is passed through.
  const updated = await updateDocument(
    documentId,
    {
      title: typeof state?.title === "string" ? state.title : document.title,
      content: serialized.content,
    },
    db,
  );

  if (!updated) {
    return { ok: false, reason: "PERSIST_FAILED" };
  }

  return { ok: true, reason: null, document: updated };
};

export {
  CONTENT_VERSION,
  validateContentSnapshot,
  initializeCollaborationState,
  serializeCollaborationState,
  persistCollaborationState,
};
