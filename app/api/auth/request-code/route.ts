import { createAuthClient, createAdminClient, getServerConfig, isValidEmail, normalizeEmail, bootstrapInitialAdmin } from "@/lib/manager-auth-server";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";

function genericResponse() {
  return Response.json({ message: "A six-digit code has been requested. Check your inbox and spam folder." });
}

export async function POST(request: Request) {
  const ipLimit = checkRateLimit("manager-otp-ip", getClientIp(request), 12, 15 * 60 * 1000);
  if (!ipLimit.allowed) {
    return Response.json(
      { error: "Too many code requests. Please try again later." },
      { status: 429, headers: { "Retry-After": String(ipLimit.retryAfterSeconds) } },
    );
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }

  const emailValue = payload && typeof payload === "object"
    ? (payload as Record<string, unknown>).email
    : null;
  if (typeof emailValue !== "string" || !isValidEmail(emailValue.trim())) {
    return Response.json({ error: "Enter a valid email address." }, { status: 400 });
  }

  const email = normalizeEmail(emailValue);
  const emailLimit = checkRateLimit("manager-otp-email", email, 8, 15 * 60 * 1000);
  if (!emailLimit.allowed) {
    return Response.json(
      { error: "Too many code requests. Please try again later." },
      { status: 429, headers: { "Retry-After": String(emailLimit.retryAfterSeconds) } },
    );
  }

  const config = getServerConfig();
  if (!config) {
    return Response.json({ error: "Authentication is not configured on the server." }, { status: 500 });
  }

  const adminClient = createAdminClient(config);
  const bootstrap = await bootstrapInitialAdmin(adminClient, email);
  if (bootstrap.error) {
    console.error("Could not bootstrap the initial manager administrator:", bootstrap.error);
  }

  const authClient = createAuthClient(config);
  const { error } = await authClient.auth.signInWithOtp({
    email,
    options: { shouldCreateUser: true },
  });
  if (error) {
    console.error("Supabase could not send a manager email code:", error);
    if (error.status === 429 || error.code === "over_email_send_rate_limit") {
      const waitMatch = error.message.match(/after\s+(\d+)\s+seconds?/i);
      const retryAfterSeconds = waitMatch ? Number(waitMatch[1]) : null;
      return Response.json(
        { error: "Too many code requests. Please wait before trying again." },
        {
          status: 429,
          headers: retryAfterSeconds && Number.isSafeInteger(retryAfterSeconds)
            ? { "Retry-After": String(retryAfterSeconds) }
            : undefined,
        },
      );
    }

    if (error.status === 0 || error.name === "AuthRetryableFetchError") {
      return Response.json(
        { error: "Could not reach Supabase Auth, so the email request did not complete. Check the connection and try again." },
        { status: 503 },
      );
    }

    return Response.json({
      error: "Could not send the verification code. Check the Supabase Auth email delivery logs.",
    }, { status: 502 });
  }

  return genericResponse();
}
