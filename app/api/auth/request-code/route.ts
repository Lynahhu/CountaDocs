import { createAuthClient, createAdminClient, getServerConfig, getManagerAccountRole, isValidEmail, normalizeEmail, bootstrapInitialAdmin } from "@/lib/manager-auth-server";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";

function genericResponse() {
  return Response.json({ message: "If this email is authorized, a six-digit code will be sent." });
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
    return Response.json({ error: "Manager sign-in is not configured. Please contact the administrator." }, { status: 500 });
  }

  const { role, error: accessError } = await getManagerAccountRole(adminClient, email);
  if (accessError) {
    console.error("Could not check manager or platform administrator access:", accessError);
    return Response.json({ error: "Could not verify access. Please try again later." }, { status: 500 });
  }
  if (!role) return genericResponse();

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

    return Response.json({
      error: "Could not send the verification code. Check the Supabase Auth email delivery logs.",
    }, { status: 502 });
  }

  return genericResponse();
}
