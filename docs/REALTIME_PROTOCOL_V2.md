# Realtime collaboration V2

Frontend versions were recovered selectively from reference `857190d`; backend lifecycle authorization, staging, transactional writes and recipient checks remain authoritative.

- Browser connections use the existing HttpOnly `access_token` cookie with credentials. Configure `FRONTEND_URL` to the browser origin. Cookie handshakes without that Origin, and all handshakes with an unapproved Origin, are rejected. Explicit token authentication remains available to non-browser clients. No frontend token API is used.
- `VITE_REALTIME_URL` optionally selects the Socket.IO origin; otherwise it is derived from `VITE_API_BASE_URL`.
- The `prosemirror` Y.XmlFragment represents the complete validated ProseMirror tree. Existing camelCase node names and bold/italic marks are accepted, as are legacy paragraph/code flat blocks. Unknown nodes, attributes, marks or legacy metadata fail closed. Stored snapshots use ProseMirror JSON; CRDT identities remain ephemeral and epochs identify their lifetime.
- Local updates carry `documentId`, `epoch`, `updateId` and binary `update`. Only one is outstanding. Matching committed acknowledgements release descendants. A confirmed persistence failure permits one explicit identical-update retry in the same epoch. Timeouts are uncertain, never reported saved. Committed publication failures trigger fresh authorized synchronization.
- Each authoritative reset creates a new Y.Doc and editor binding. Old-epoch bytes are never replayed. Pending content is retained separately in memory and, when available, per-user/per-document sessionStorage. Recovery offers JSON export, comparison and confirmed replacement as a new edit. Reconciliation across epochs is deliberately manual: snapshot-only persistence cannot establish which uncertain edits committed.
- Body edits save automatically. The existing authenticated PATCH accepts `titleOnly: true` to update a title without replacing concurrent body changes. REST body replacements notify connected clients to obtain a fresh epoch.
- Presence/cursor coordinates use the existing bounded block-index/offset protocol, with server-derived identity colors. These ephemeral coordinates can drift during concurrent edits; they do not carry CRDT-relative positions.

Recovery storage is tab-scoped and quota-limited, not a durable backup. Export before closing the tab when a draft cannot be saved. Retained drafts are never automatically merged or submitted after permission loss.

Verification: `npm exec --no -- vitest run` in frontend; `npm test` and `npm run test:lifecycle` in backend (the latter enforces dedicated local database identity before fixtures). For DOM/editor binding checks, serve frontend with `npm run dev` and open `/tests/collaboration-browser.html` in an isolated browser profile. This harness uses fake sockets only and reports ten checks in the page; it accesses no database.
