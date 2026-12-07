import "dotenv/config";
import assert from "node:assert/strict";
import pg from "pg";
import { seedLocalTestUsers } from './seed-test-users.core.mjs';
import { assertLifecycleTestTarget } from "../src/database/lifecycleTestSafety.js";

assert.equal(process.env.NODE_ENV, "development", "Seed requires NODE_ENV=development");
assertLifecycleTestTarget(process.env.DATABASE_URL);
const target = new URL(process.env.DATABASE_URL);
assert.ok(["postgres:", "postgresql:"].includes(target.protocol) && !target.hash, "Invalid database URL");
const password = process.env.TEST_USER_PASSWORD;
assert.ok(typeof password === "string" && password.length >= 12 && Buffer.byteLength(password) <= 72, "Set TEST_USER_PASSWORD (12+ characters, at most 72 bytes)");
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
try {
  await client.connect();
  await seedLocalTestUsers(client, password);
  console.log("Local test users ready: owner@example.test, editor@example.test, viewer@example.test (existing users unchanged).");
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  throw error;
} finally { await client.end(); }
