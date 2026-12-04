import "dotenv/config";
import assert from "node:assert/strict";
import pg from "pg";
import { hashPassword } from "../src/modules/auth/password.js";
import { assertLifecycleTestTarget, verifyLifecycleTestIdentity } from "../src/database/lifecycleTestSafety.js";

assert.equal(process.env.NODE_ENV, "development", "Seed requires NODE_ENV=development");
assertLifecycleTestTarget(process.env.DATABASE_URL);
const target = new URL(process.env.DATABASE_URL);
assert.ok(["postgres:", "postgresql:"].includes(target.protocol) && !target.hash, "Invalid database URL");
const password = process.env.TEST_USER_PASSWORD;
assert.ok(typeof password === "string" && password.length >= 12 && Buffer.byteLength(password) <= 72, "Set TEST_USER_PASSWORD (12+ characters, at most 72 bytes)");
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
try {
  await client.connect();
  await verifyLifecycleTestIdentity(client);
  await client.query("BEGIN");
  await client.query("SELECT pg_advisory_xact_lock(8145521)");
  for (const name of ["owner", "editor", "viewer"]) {
    const email = `${name}@example.test`, username = `local_test_${name}`;
    const existing = await client.query("SELECT id, username, email_verified, EXISTS(SELECT 1 FROM password_credentials p WHERE p.user_id=users.id) AS has_password FROM users WHERE email=$1 FOR UPDATE", [email]);
    if (existing.rows.length) {
      assert.equal(existing.rows[0].username, username, "Seed address belongs to an unexpected account");
      assert.ok(existing.rows[0].email_verified && existing.rows[0].has_password, "Existing seed account is not verified or lacks a password");
      // Existing accounts and passwords are intentionally unchanged on rerun.
      continue;
    }
    const { rows: [user] } = await client.query(`INSERT INTO users(username,email,email_verified,identity_color)
      VALUES($1,$2,TRUE,'#547D74') RETURNING id`, [username, email]);
    await client.query("INSERT INTO password_credentials(user_id,password_hash) VALUES($1,$2)", [user.id, await hashPassword(password)]);
  }
  await client.query("COMMIT");
  console.log("Local test users ready: owner@example.test, editor@example.test, viewer@example.test (existing users unchanged).");
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  throw error;
} finally { await client.end(); }
