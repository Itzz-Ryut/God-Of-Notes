import "dotenv/config";
import {test} from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import pg from "pg";
import {verifyPassword} from "../src/modules/auth/password.js";
import {assertLifecycleTestTarget, verifyLifecycleTestIdentity} from "../src/database/lifecycleTestSafety.js";
const cwd = fileURLToPath(new URL("../", import.meta.url));
const run = (code, overrides = {}) => spawnSync(process.execPath, ["--input-type=module", "-e", code], {
  cwd, encoding: "utf8", env: {...process.env, DATABASE_URL: "postgres://unused:unused@127.0.0.1:1/unused", JWT_SECRET: "local-test-only", EMAIL_TRANSPORT: "brevo", ...overrides}
});
for (const mode of ["production", "test", "staging", ""]) test(`console transport refuses ${mode || "unset"} mode at startup`, () => {
  const result = run('await import("./src/config/env.js")', {NODE_ENV: mode, EMAIL_TRANSPORT: "console"});
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requires NODE_ENV=development/);
});
test("production defaults to Brevo and never logs OTP or reset tokens", () => {
  const result = run(`const {default:env}=await import("./src/config/env.js");
    if(env.emailTransport!=="brevo") throw Error("bad transport");
    const mail=await import("./src/modules/auth/email.service.js");
    for(const send of [()=>mail.sendVerificationOtp({email:"owner@example.test",otp:"secret-otp"}),()=>mail.sendPasswordResetEmail({email:"owner@example.test",resetToken:"secret-reset"})]) {try{await send()}catch{}}
    env.emailTransport="console";try{await mail.sendVerificationOtp({email:"owner@example.test",otp:"secret-otp"})}catch{}`, {NODE_ENV: "production", EMAIL_TRANSPORT: "", BREVO_API_KEY: "", FRONTEND_URL: "http://localhost:5173"});
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes("secret-otp") && !result.stdout.includes("secret-reset"));
});
test("explicit development transport prints local OTP but redacts reset links without contacting Brevo", () => {
  const result = run(`globalThis.fetch=()=>{throw Error("must not send")};
    const mail=await import("./src/modules/auth/email.service.js");
    await mail.sendVerificationOtp({email:"owner@example.test",otp:"local-otp"});
    await mail.sendPasswordResetEmail({email:"owner@example.test",resetToken:"local-reset"});`, {NODE_ENV:"development", EMAIL_TRANSPORT:"console", FRONTEND_URL:"http://localhost:5173"});
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /local-otp/); assert.ok(!result.stdout.includes('local-reset')); assert.match(result.stdout, /reset-content-redacted/);
});
for (const overrides of [
  {NODE_ENV:"production"}, {DATABASE_URL:"postgres://lifecycle_test_user:x@remote.example.test/god_of_notes_lifecycle_test"},
  {DATABASE_URL:"postgres://lifecycle_test_user:x@localhost/production"},
  {DATABASE_URL:"postgres://postgres:x@localhost/god_of_notes_lifecycle_test"},
  {DATABASE_URL:"postgres://lifecycle_test_user:x@localhost/god_of_notes_lifecycle_test?host=remote"},
]) test(`seed refuses unsafe environment ${JSON.stringify(overrides)}`, () => {
  const result = run('await import("./scripts/seed-test-users.mjs")', {NODE_ENV:"development", TEST_USER_PASSWORD:"test-password-only", ...overrides});
  assert.notEqual(result.status,0);
});
test("seed is idempotent, verified, hashed and authenticatable with isolated local fixtures", async () => {
  assertLifecycleTestTarget(process.env.DATABASE_URL);
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const created = [], originalMode = process.env.NODE_ENV;
  let applicationPool;
  const namespace = randomUUID().replaceAll('-', '').slice(0,12);
  const emails = ['owner','editor','viewer'].map(name => `${name}.${namespace}@example.test`);
  try {
    await verifyLifecycleTestIdentity(client);
    assert.equal((await client.query('SELECT id FROM users WHERE email=ANY($1)', [emails])).rowCount, 0, 'Fresh namespace required');
    process.env.NODE_ENV = 'development';
    const { seedLocalTestUsers } = await import('../scripts/seed-test-users.core.mjs');
    const password = `Local-${randomUUID()}!`;
    await seedLocalTestUsers(client, password, namespace);
    const seeded = await client.query('SELECT u.*,p.password_hash FROM users u JOIN password_credentials p ON p.user_id=u.id WHERE email=ANY($1) ORDER BY email', [emails]);
    created.push(...seeded.rows.map(row => row.id));
    assert.equal(seeded.rowCount, 3);
    const { login } = await import('../src/modules/auth/auth.service.js');
    applicationPool = (await import('../src/database/pool.js')).default;
    for (const row of seeded.rows) {
      assert.equal(row.email_verified, true); assert.ok(row.password_hash !== password, 'Passwords must be hashed');
      assert.ok(await verifyPassword(password, row.password_hash));
      assert.equal((await login({ identifier: row.username, password })).user.id, row.id);
    }
    await seedLocalTestUsers(client, `Other-${randomUUID()}!`, namespace);
    const again = await client.query('SELECT u.*,p.password_hash FROM users u JOIN password_credentials p ON p.user_id=u.id WHERE email=ANY($1) ORDER BY email', [emails]);
    assert.ok(JSON.stringify(again.rows) === JSON.stringify(seeded.rows), 'Rerun must preserve fixture IDs, hashes and all fields');
  } finally {
    if (originalMode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = originalMode;
    if (created.length) await client.query('DELETE FROM users WHERE id=ANY($1::uuid[]) AND email=ANY($2)', [created, emails]);
    await applicationPool?.end();
    await client.end();
  }
});
