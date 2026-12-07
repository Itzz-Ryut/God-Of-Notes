import env from "../../config/env.js";

const EMAIL_ENDPOINT = "https://api.brevo.com/v3/smtp/email";

// Only fixed diagnostic fields are logged. Provider data is never logged.
async function deliverEmail({ email, subject, textContent, operation, correlationId }) {
  if (env.emailTransport === "console") {
    if (process.env.NODE_ENV !== "development") throw new Error("Development email transport forbidden");
    if (operation === 'sendPasswordResetEmail') {
      // Even explicit development transport must not disclose bearer tokens.
      // Reset testing uses intercepted email; this is not inbox delivery.
      console.log(JSON.stringify({ service: 'development-email', operation, stage: 'reset-content-redacted' }));
      return;
    }
    console.log(JSON.stringify({ service: "development-email", email, subject, textContent }));
    return;
  }
  if (env.emailTransport !== "brevo") throw new Error("Unsupported email transport");
  const safeCorrelationId = typeof correlationId === "string" && /^[a-zA-Z0-9._-]{1,64}$/.test(correlationId)
    ? correlationId : "none";
  const apiKey = env.brevoApiKey?.trim();
  const senderEmail = env.brevoSenderEmail?.trim();
  if (!apiKey) throw new Error("BREVO_API_KEY not configured");
  if (!senderEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(senderEmail)) {
    throw new Error("BREVO_SENDER_EMAIL not configured or invalid");
  }
  const start = Date.now();
  let failure = "request_failed";
  try {
    const response = await fetch(EMAIL_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "api-key": apiKey },
      body: JSON.stringify({
        sender: { email: senderEmail, name: env.brevoSenderName?.trim() || "GoD of NOTES" },
        to: [{ email }], subject, textContent,
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      failure = "provider_rejected";
      throw new Error();
    }
    failure = "invalid_response";
    const data = await response.json();
    if (typeof data?.messageId !== "string" || !data.messageId.trim()) throw new Error();
    // Acceptance is not confirmation of inbox delivery.
    console.log(JSON.stringify({ service: "email", provider: "brevo", operation,
      correlationId: safeCorrelationId, timestamp: new Date().toISOString(),
      stage: "email-provider-accepted", accepted: true, durationMs: Date.now() - start }));
  } catch {
    console.log(JSON.stringify({ service: "email", provider: "brevo", operation,
      correlationId: safeCorrelationId, timestamp: new Date().toISOString(),
      stage: "email-send-failed", accepted: false, reason: failure, durationMs: Date.now() - start }));
    throw new Error(`Email request failed: ${failure}`);
  }
}

async function sendVerificationOtp({ email, otp, correlationId = "none" }) {
  await deliverEmail({ email, correlationId, operation: "sendVerificationOtp",
    subject: "GoD of NOTES — Verification Code",
    textContent: `Your verification code is: ${otp}\nThis code expires in 10 minutes.` });
}

async function sendPasswordResetEmail({ email, resetToken, correlationId = "none" }) {
  let frontend;
  try {
    frontend = new URL(env.frontendUrl);
    if (!["http:", "https:"].includes(frontend.protocol) || frontend.username || frontend.password ||
        frontend.pathname !== "/" || frontend.search || frontend.hash) throw new Error();
  } catch {
    throw new Error("FRONTEND_URL must be an HTTP(S) origin for password-reset email");
  }
  const resetUrl = new URL("/reset-password", frontend);
  resetUrl.searchParams.set("token", resetToken);
  const resetLink = resetUrl.href;
  await deliverEmail({ email, correlationId, operation: "sendPasswordResetEmail",
    subject: "GoD of NOTES — Password Reset",
    textContent: `You requested a password reset. Use this link within 15 minutes:\n${resetLink}\nIf you did not request this, ignore this email.` });
}

export { sendVerificationOtp, sendPasswordResetEmail };
