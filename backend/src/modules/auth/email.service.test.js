import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
process.env.DATABASE_URL = "postgres://isolated:isolated@127.0.0.1:1/unused";
process.env.JWT_SECRET = "isolated-test-secret";
const { default: env } = await import("../../config/env.js");
const { sendVerificationOtp: otp, sendPasswordResetEmail: reset } = await import("./email.service.js");
const originalFetch = globalThis.fetch;
const originalLog = console.log;
const originalConfig = { ...env };
let calls, logs;
beforeEach(() => {
  Object.assign(env, { brevoApiKey: "fake-api-secret", brevoSenderEmail: "sender@example.test", brevoSenderName: undefined, frontendUrl: "https://app.example.test" });
  calls = []; logs = [];
  console.log = (...args) => logs.push(args.join(" "));
  globalThis.fetch = async (...args) => { calls.push(args); return new Response(JSON.stringify({ messageId: "accepted-id" }), { status: 201 }); };
});
afterEach(() => {
  globalThis.fetch = originalFetch; console.log = originalLog; Object.assign(env, originalConfig);
  const output = logs.join(" ");
  for (const value of [...Object.values(inputs), "fake-api-secret", "secret provider body", "accepted-id", "misleading", "https://app.example.test/reset-password"]) {
    assert.ok(!output.includes(value), `logs must omit sensitive value: ${value}`);
  }
});
const inputs = { email: "recipient@example.test", otp: "918273", resetToken: "secret-reset-token", correlationId: "unsafe\ncorrelation@example.test" };
for (const [name, send] of [["OTP", otp], ["reset", reset]]) {
  for (const failed of [false, true]) test(`${name}: correlation ID and timestamp on ${failed ? "failure" : "acceptance"}`, async () => {
    if (failed) globalThis.fetch = async () => { throw new Error("private-content"); };
    const started = Date.now();
    const request = send({ ...inputs, correlationId: "request-123.test_id" });
    if (failed) await assert.rejects(request, /request_failed/);
    else await request;
    assert.equal(logs.length, 1);
    const entry = JSON.parse(logs[0]);
    assert.equal(entry.correlationId, "request-123.test_id");
    assert.equal(entry.stage, failed ? "email-send-failed" : "email-provider-accepted");
    assert.equal(entry.timestamp, new Date(entry.timestamp).toISOString());
    assert.ok(Date.parse(entry.timestamp) >= started && Date.parse(entry.timestamp) <= Date.now());
    assert.ok(!logs.join().includes("private-content"));
  });
  test(`${name}: rejects unsafe correlation IDs without coercion`, async () => {
    for (const correlationId of [undefined, null, "", 123, {}, { toString() { throw new Error("must not coerce"); } }, "x".repeat(65), "line\nbreak", "line\rbreak", "recipient@example.test", "https://app.example.test/reset-password?token=secret", '"injected":true']) {
      logs.length = 0;
      await send({ ...inputs, correlationId });
      assert.equal(JSON.parse(logs[0]).correlationId, "none");
    }
  });
  test(`${name}: HTTP 201, headers, payload and acceptance`, async () => {
    await send(inputs);
    assert.equal(calls.length, 1);
    const [url, init] = calls[0];
    assert.equal(url, "https://api.brevo.com/v3/smtp/email");
    assert.equal(init.method, "POST");
    assert.deepEqual(init.headers, { "Content-Type": "application/json", Accept: "application/json", "api-key": env.brevoApiKey });
    assert.ok(init.signal instanceof AbortSignal);
    const payload = JSON.parse(init.body);
    assert.deepEqual(payload.sender, { email: env.brevoSenderEmail, name: "GoD of NOTES" });
    assert.deepEqual(payload.to, [{ email: inputs.email }]);
    assert.equal(payload.subject, `GoD of NOTES — ${name === "OTP" ? "Verification Code" : "Password Reset"}`);
    assert.ok(payload.textContent.includes(name === "OTP" ? inputs.otp : `${env.frontendUrl}/reset-password?token=${inputs.resetToken}`));
    assert.ok(payload.textContent.includes(name === "OTP" ? "10 minutes" : "15 minutes"));
    assert.equal(JSON.parse(logs[0]).accepted, true);
    assert.ok(!logs.join().includes("delivered"));
  });
  for (const status of [401, 403, 429, 500]) test(`${name}: rejects HTTP ${status} even with messageId`, async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ messageId: "misleading", message: inputs.resetToken }), { status });
    await assert.rejects(send(inputs), /provider_rejected/);
  });
  for (const value of [null, {}, { messageId: null }, { messageId: 123 }, { messageId: "" }, { messageId: "   " }]) test(`${name}: invalid messageId ${JSON.stringify(value)}`, async () => {
    globalThis.fetch = async () => new Response(JSON.stringify(value), { status: 201 });
    await assert.rejects(send(inputs), /invalid_response/);
  });
  test(`${name}: malformed JSON`, async () => {
    globalThis.fetch = async () => new Response("secret provider body {", { status: 201 });
    await assert.rejects(send(inputs), /invalid_response/);
  });
  test(`${name}: network failure and sensitive data redaction`, async () => {
    const secret = JSON.stringify({ ...inputs, apiKey: env.brevoApiKey, content: "private-content" });
    globalThis.fetch = async () => { throw new Error(secret); };
    await assert.rejects(send(inputs), err => { assert.ok(!err.message.includes(secret)); return /request_failed/.test(err.message); });
    const output = logs.join();
    for (const value of [...Object.values(inputs), env.brevoApiKey, "private-content"]) assert.ok(!output.includes(value));
  });
  test(`${name}: actual five-second abort`, async () => {
    const started = Date.now();
    globalThis.fetch = async (_url, { signal }) => new Promise((_resolve, reject) => {
      const keepAlive = setTimeout(() => reject(new Error("timeout failed")), 6500);
      signal.addEventListener("abort", () => { clearTimeout(keepAlive); reject(signal.reason); }, { once: true });
    });
    await assert.rejects(send(inputs), /request_failed/);
    assert.ok(Date.now() - started >= 4900);
    assert.ok(Date.now() - started < 6400);
  });
  for (const [key, value] of [["brevoApiKey", undefined], ["brevoApiKey", " "], ["brevoSenderEmail", undefined], ["brevoSenderEmail", " "], ["brevoSenderEmail", "invalid"]]) test(`${name}: invalid configuration ${key} ${value}`, async () => {
    env[key] = value;
    await assert.rejects(send(inputs), /not configured/);
    assert.equal(calls.length, 0);
  });
}
test("configured sender name", async () => { env.brevoSenderName = "Custom Sender"; await otp(inputs); assert.equal(JSON.parse(calls[0][1].body).sender.name, "Custom Sender"); });

for (const frontendUrl of [undefined, "", "relative", "javascript:alert(1)", "https://name:password@app.example.test", "https://app.example.test/path", "https://app.example.test?query=1", "https://app.example.test#fragment"]) test(`reset: refuses invalid frontend origin ${frontendUrl}`, async () => {
  env.frontendUrl = frontendUrl;
  await assert.rejects(reset(inputs), /FRONTEND_URL/);
  assert.equal(calls.length, 0);
});
test("reset: normalizes a trailing slash and encodes the reset token", async () => {
  env.frontendUrl = "https://app.example.test/";
  await reset({ ...inputs, resetToken: "value&other=secret?" });
  const text = JSON.parse(calls[0][1].body).textContent;
  assert.ok(text.includes("https://app.example.test/reset-password?token=value%26other%3Dsecret%3F"));
});
