import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

// Load the actual auth source with synthetic dependencies. No database module
// or database driver can be imported by this harness.
async function harness({ missing = false, credential = true, cooldown = false, verified = false } = {}) {
  const source = await readFile(new URL("./auth.service.js", import.meta.url), "utf8");
  const events = [];
  const user = { id: "isolated-user", email: "isolated@example.test", username: "isolated", email_verified: verified };
  const record = name => async () => { events.push(name); };
  const context = vm.createContext({ Date });
  const mod = new vm.SourceTextModule(source, { context });
  await mod.link(async specifier => {
    const names = [...source.matchAll(/import\s+([\s\S]*?)\s+from\s+"([^"]+)"/g)]
      .filter(match => match[2] === specifier)
      .flatMap(match => match[1].startsWith("{") ? match[1].slice(1, -1).split(",").map(s => s.trim()).filter(Boolean) : ["default"]);
    const exports = Object.fromEntries(names.map(name => [name, record(name)]));
    if (specifier.endsWith("auth.repository.js")) Object.assign(exports, {
      findUserByEmail: async () => missing ? null : user,
      findUserByUsername: async () => null,
      createUser: async () => user,
      findPasswordCredentialByUserId: async () => credential ? {} : null,
      findLatestEmailVerificationByUserId: async () => cooldown ? { created_at: new Date().toISOString() } : null,
    });
    if (specifier.endsWith("auth.validation.js")) for (const name of names) exports[name] = () => {};
    if (specifier.endsWith("transaction.js")) exports.default = async fn => fn({});
    if (specifier.endsWith("AppError.js")) exports.default = class extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } };
    if (specifier.endsWith("errorCodes.js")) exports.default = { OTP_RESEND_COOLDOWN: "OTP_RESEND_COOLDOWN" };
    if (specifier.endsWith("email.service.js")) {
      for (const name of names) exports[name] = async () => { events.push(name); throw new Error("sanitized email failure"); };
    }
    if (specifier.endsWith("password.js")) exports.hashPassword = async () => "isolated-hash";
    if (specifier.endsWith("otp.js")) Object.assign(exports, { generateOtp: () => "123456", hashOtp: async () => "isolated-otp-hash", getOtpExpiry: () => new Date() });
    if (specifier.endsWith("passwordReset.js")) Object.assign(exports, { generateResetToken: () => "isolated-token", hashResetToken: () => "isolated-token-hash", getResetTokenExpiry: () => new Date() });
    const dependency = new vm.SyntheticModule(names, function () { for (const name of names) this.setExport(name, exports[name]); }, { context });
    return dependency;
  });
  await mod.evaluate();
  return { auth: mod.namespace, events };
}
const generic = "If an account exists for this email, a password reset link has been sent";
test("registration preserves email failure propagation after persisted verification", async () => {
  const { auth, events } = await harness({ missing: true });
  await assert.rejects(auth.register({ username: "isolated", email: "isolated@example.test", password: "Test-only-password1!" }), /sanitized email failure/);
  assert.ok(events.indexOf("createEmailVerification") < events.indexOf("sendVerificationOtp"));
  assert.ok(events.includes("createPasswordCredential"));
});
test("resend verification preserves failure propagation and verification creation", async () => {
  const { auth, events } = await harness();
  await assert.rejects(auth.resendVerification({ email: "isolated@example.test" }, "test-correlation"), /sanitized email failure/);
  assert.deepEqual(events, ["invalidatePreviousEmailVerifications", "createEmailVerification", "sendVerificationOtp"]);
});
test("resend verification preserves 60-second cooldown", async () => {
  const { auth, events } = await harness({ cooldown: true });
  await assert.rejects(auth.resendVerification({ email: "isolated@example.test" }), err => err.status === 429 && err.code === "OTP_RESEND_COOLDOWN");
  assert.deepEqual(events, []);
});
test("forgot password preserves generic response on email failure", async () => {
  const { auth, events } = await harness({ verified: true });
  assert.equal((await auth.forgotPassword({ email: "isolated@example.test" })).message, generic);
  assert.deepEqual(events, ["invalidatePreviousPasswordResets", "createPasswordReset", "sendPasswordResetEmail"]);
});
for (const options of [{ missing: true }, { verified: false }]) test(`forgot password preserves generic response without email ${JSON.stringify(options)}`, async () => {
  const { auth, events } = await harness(options);
  assert.equal((await auth.forgotPassword({ email: "isolated@example.test" })).message, generic);
  assert.deepEqual(events, []);
});
test('verified Google-only accounts issue reset tokens without creating credentials, including on delivery failure', async () => {
  const { auth, events } = await harness({ verified: true, credential: false });
  assert.equal((await auth.forgotPassword({ email: 'isolated@example.test' })).message, generic);
  assert.deepEqual(events, ['invalidatePreviousPasswordResets', 'createPasswordReset', 'sendPasswordResetEmail']);
});
