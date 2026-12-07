// Observation ordering only, not a second persisted title or a write revision.
// Participating operations acquire the lifecycle advisory lock before BEGIN.
// Full PostgreSQL transaction IDs therefore order title observations across
// requests and process restarts; the ordinal orders nested calls in one tx.
const ordinals = new WeakMap();
export async function documentTitleMetadata(document, client) {
  const { rows } = await client.query('SELECT txid_current()::text AS version');
  const ordinal = (ordinals.get(client) ?? 0) + 1;
  ordinals.set(client, ordinal);
  return { documentId: document.id, title: document.title, titleVersion: `${rows[0].version}:${ordinal}` };
}
