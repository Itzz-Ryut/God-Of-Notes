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
test("seed is idempotent, verified, hashed and authenticatable on the dedicated local database", async () => {
  assertLifecycleTestTarget(process.env.DATABASE_URL);
  const client=new pg.Client({connectionString:process.env.DATABASE_URL});
  await client.connect();
  const created=[];
  try {
    await verifyLifecycleTestIdentity(client);
    const emails=["owner@example.test","editor@example.test","viewer@example.test"];
    const before=await client.query("SELECT id,email FROM users WHERE email=ANY($1)",[emails]);
    assert.equal(before.rowCount,0,"Seed integration test requires unused reserved addresses");
    const password=`Local-${randomUUID()}!`;
    const invoke=()=>run('await import("./scripts/seed-test-users.mjs")',{NODE_ENV:"development",DATABASE_URL:process.env.DATABASE_URL,TEST_USER_PASSWORD:password});
    const first=invoke();
    const seeded=await client.query("SELECT u.*,p.password_hash FROM users u JOIN password_credentials p ON p.user_id=u.id WHERE email=ANY($1) ORDER BY email",[emails]);
    created.push(...seeded.rows.map(row=>row.id));
    assert.equal(first.status,0,first.stderr); assert.equal(seeded.rowCount,3);
    for(const row of seeded.rows) { assert.equal(row.email_verified,true); assert.notEqual(row.password_hash,password); assert.ok(await verifyPassword(password,row.password_hash)); }
    const second=invoke();assert.equal(second.status,0,second.stderr);
    const again=await client.query("SELECT u.*,p.password_hash FROM users u JOIN password_credentials p ON p.user_id=u.id WHERE email=ANY($1) ORDER BY email",[emails]);
    assert.deepEqual(again.rows,seeded.rows);
  } finally { if(created.length) await client.query("DELETE FROM users WHERE id=ANY($1::uuid[])",[created]); await client.end(); }
});
