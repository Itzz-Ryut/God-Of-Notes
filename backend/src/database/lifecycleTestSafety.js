import assert from "node:assert/strict";

const assertLifecycleTestTarget = (connectionString) => {
  const target = new URL(connectionString);
  assert.ok(["localhost", "127.0.0.1"].includes(target.hostname), "ABORT: nonlocal database");
  assert.equal(target.port || "5432", "5432", "ABORT: wrong port");
  assert.equal(decodeURIComponent(target.pathname.slice(1)), "god_of_notes_lifecycle_test");
  assert.equal(decodeURIComponent(target.username), "lifecycle_test_user");
  for (const key of target.searchParams.keys()) {
    assert.ok(key === "sslmode" && target.searchParams.get(key) === "disable",
      "ABORT: unexpected connection override");
  }
};

const verifyLifecycleTestIdentity = async (client) => {
  const { rows: [identity] } = await client.query(`SELECT current_database() AS database,
    current_user AS role, host(inet_server_addr()) AS address, inet_server_port() AS port`);
  assert.equal(identity.database, "god_of_notes_lifecycle_test", "ABORT: database mismatch");
  assert.equal(identity.role, "lifecycle_test_user", "ABORT: role mismatch");
  assert.ok(["127.0.0.1", "::1"].includes(identity.address), "ABORT: nonlocal server");
  assert.equal(identity.port, 5432, "ABORT: server port mismatch");
  return identity;
};

const assertNoPreexistingOrphans = async (client) => {
  const { rows } = await client.query("SELECT id FROM documents WHERE document_state = 'ORPHANED'");
  assert.equal(rows.length, 0, "ABORT: pre-existing orphan records require exclusive test isolation");
};

export { assertLifecycleTestTarget, verifyLifecycleTestIdentity, assertNoPreexistingOrphans };
