# Lifecycle Contract V1.0

Approved scope: D6.4.3F, backend only. Document ownership and workspace
associations are independent. Adoption never assigns personal ownership.

## Approved decisions

| Decision | Required behavior | Implementation boundary |
| --- | --- | --- |
| LC-D01 | Authorized workspace editors retain HTTP and realtime editing after owner trash. | Shared authorization resolver; transactional HTTP/realtime writes. |
| LC-D02 | Owner trash atomically revokes all direct document grants. Restore never recreates them. | Document trash transaction deletes grants and changes state together. |
| LC-D03 | Permanent personal removal with active associations yields `ACTIVE`, `owner_id = NULL`. | Shared ownerless lifecycle participant. |
| LC-D04 | Permanent personal removal without active associations yields `ORPHANED` with seven-day retention. | Shared participant sets `orphaned_at`; repeated classification preserves it. |
| LC-D05 | Removing the final active association of an ownerless document triggers orphan classification. | Association removal and permanent workspace deletion classify in their transaction. |
| LC-D06 | Orphan recovery requires explicit adoption. | Ordinary association add/restore rejects orphans. |
| LC-D07 | Adoption requires ownership of an active workspace with a historical association to the document. | Adoption verifies workspace state, owner, OWNER membership and existing association. |
| LC-D08 | Adoption is rejected at or after seven days from `orphaned_at`, even if cleanup has not run. | Guarded adoption UPDATE uses the database wall clock and a strict retention inequality. |
| LC-D09 | Active associations inside trashed workspaces protect content until permanent workspace deletion. | Protection counts association state independently of workspace state; access still requires an active workspace. |
| LC-D10 | Personal owners can view, restore and permanently remove owner-trashed documents, but cannot edit through personal ownership. | Owner trash grants personal VIEWER access; independent workspace editor authority still permits editing. |
| LC-D11 | Document owners or effective EDITORs may attach ACTIVE documents to workspaces where they have document-management authority. | The association transaction independently checks destination OWNER/EDITOR authority, ACTIVE document state and current source edit permission using existing precedence. VIEWER and NO_ACCESS are rejected; orphan recovery remains explicit adoption. |

## Transitions and authority

- Personal owner trash: `ACTIVE → OWNER_TRASHED`; delete direct grants atomically.
- Personal owner restore: `OWNER_TRASHED → ACTIVE`; preserve current associations;
  do not recreate grants.
- Personal permanent removal: requires actual ownership and `OWNER_TRASHED`;
  clear ownership and classify by active associations across every workspace.
- Account deletion: reuse the same classification for previously owned documents
  and revoke their direct grants. Existing workspace ownership FK restrictions
  remain in force; this change does not introduce an account transfer/deletion policy.
- Association removal: preserve owned documents; classify ownerless documents
  after the association becomes `WORKSPACE_TRASHED`.
- Workspace trash/restore: preserve membership and association rows. Trashed
  workspaces grant no document access and reject ordinary workspace operations.
- Permanent workspace deletion: requires a trashed workspace and its current
  owner; delete only the workspace and its dependent rows, then classify affected
  ownerless documents. Other active associations continue protecting documents.
- Adoption: require `ORPHANED`, null owner, non-null unexpired `orphaned_at`, active
  workspace, actual workspace ownership, OWNER membership and historical association.
  Reactivate the association and change the document to `ACTIVE`, clearing
  `orphaned_at`, in one transaction. A failed state/deadline guard rolls everything back.
- Cleanup: delete only expired `ORPHANED` documents by `orphaned_at`, including the
  seven-day boundary. Ordinary document access to orphans is denied.

`ACTIVE` authorization keeps the existing precedence: personal owner, then direct
permission, then the highest workspace permission. For `OWNER_TRASHED`, direct
grants have no authority; an active workspace path determines access first,
otherwise the personal owner has view access. Listing metadata follows the same
rules. Lifecycle actions check actual ownership rather than inferred edit permission.

## Concurrency and realtime

The existing transaction utility acquires advisory lock `(643, 1)` before
beginning a transaction or taking row locks, and holds it through commit and
post-commit live-state publication. Lifecycle mutations, membership/ownership changes, direct
permission writes, document reads/writes, cleanup and realtime sensitive events
participate in this ordering. Nested participants reuse the same client. State
and authorization checks run after lock acquisition using that client. Existing
document row locks and guarded workspace/association/adoption writes remain.

Lock acquisition is bounded to 1 second. The transaction and its publication
phase share a 10-second wall-clock deadline; SQL statements and idle transactions
also have server-side timeouts. Cleanup queries have a 1-second client timeout.
Previous session settings are restored before normal pool release; timed-out or
uncertain connections are discarded, releasing PostgreSQL session locks. A late
callback cannot use its closed transaction client. Pool checkout retains its
existing 5-second bound.

Nested participants must explicitly pass the active transaction client. Starting
a new transaction from the same async chain, or nesting in a post-commit effect,
fails immediately rather than waiting on its own lock. A post-commit failure is
reported as `PUBLICATION_FAILED` with `committed: true`; an uncertain COMMIT is
`COMMIT_OUTCOME_UNKNOWN` with `committed: null`. Neither is a permission rejection.
Affected sessions are invalidated and must resynchronize.

This intentionally coarse V1 lock serializes independent documents as well as
multi-workspace operations. It favors correctness for the existing single
realtime process; high throughput would require a separate lock-granularity review.
Direct SQL writers must follow the same protocol; repositories remain persistence
primitives, not independently authorized service entry points.

Realtime joins, updates and cursor events revalidate current authority inside
their transaction. Each socket has exactly one document membership. Joining a
different document removes its old registry entry, presence and every old document
room; repeat joins do not increase connection counts. Leave and disconnect clean
registry and rooms consistently. Content publication enumerates actual room
recipients, validates matching registered server identity and current access, and
emits individually. Unregistered/revoked sockets receive no document content.
Personal owners retaining view access can receive content but cannot submit edits
through personal ownership; independent workspace EDITOR authority still works.

Accepted edits persist inside their authorization transaction. Staged CRDT changes
are published only after commit; rollback discards publication. HTTP edits to a
live session still reconcile through its CRDT. Every accepted Yjs edit writes a
canonical snapshot immediately. Obsolete dirty/debounce/final-flush interfaces
have been removed. Shutdown drains pending handlers and destroys idle sessions;
there is no delayed snapshot to replay after revocation or adoption. The existing
single realtime process assumption remains.

### Realtime protocol version 2 (frontend phase requirement)

- `document:synced` includes `protocolVersion: 2`, `epoch` and `reset: true`.
  Replace the local Y.Doc from this full authoritative state; do not merge an
  earlier session's CRDT identities into a reconstructed session.
- `document:update` must include the current `epoch` and a nonempty `updateId`
  (maximum 128 characters), in addition to `documentId` and update bytes.
- `document:update:accepted` includes `committed: true`, matching `updateId` and
  `epoch`. It is sent only after persistence and COMMIT, and never for dependency-
  pending updates. The server discards staged missing structs/delete sets.
- `document:resync-required` is metadata only and carries `code`, `updateId` when
  available, `resyncRequired: true` and `committed: false`, `true`, or `null`.
  False means the attempt was not committed (including missing predecessors).
  True means it committed but publication failed. Null means the outcome of
  COMMIT is unknown. True/null require authoritative resynchronization before
  retrying; never blindly regenerate an edit whose commit outcome is uncertain.
- Clients must retain unacknowledged update bytes. Within the same epoch, retry a
  failed predecessor before dependent updates. Rejoin for an authorized full
  reset when recovery cannot continue; preserve unsaved drafts separately for
  user recovery, rather than replaying old-epoch bytes into a new epoch.
- Legacy updates missing protocol fields are rejected with a resync requirement.
  No frontend implementation is included in D6.4.4A.

## Automated verification and database safety

Run from `backend`:

```text
npm test
npm run test:lifecycle
```

The lifecycle suite validates the configured host (`localhost` or `127.0.0.1`),
port `5432`, database `god_of_notes_lifecycle_test` and role
`lifecycle_test_user` before importing the application pool. Each checked-out
connection verifies actual server address, port, current database and current
role before use. Any mismatch aborts. No credentials are printed.

Fixtures use tracked UUIDs and `.invalid` email addresses; no email or OAuth
requests are made. Teardown removes only tracked workspaces, documents and users
and asserts their absence. Cleanup tests refuse to start if any pre-existing orphan records exist,
including unexpired orphans. Startup failure performs no fixture mutations. No migrations or dependencies are needed.

Coverage includes all eleven decisions, permission precedence, HTTP and socket
boundaries, multiple-workspace survival, invalid transitions, account deletion,
adoption rollback/expiry, stale persistence and concurrent lifecycle operations.
