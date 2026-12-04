import { createAuthClient, createAdminClient, getServerConfig, getManagerAccountRole, isValidEmail, normalizeEmail, registerManagerSession } from "@/lib/manager-auth-server";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { NextResponse } from "next/server";
import { isSameOriginRequest, setAuthCookies } from "@/lib/auth-cookies";

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return Response.json({ error: "Cross-origin verification requests are not allowed." }, { status: 403 });
  }

  const ipLimit = checkRateLimit("manager-otp-verify-ip", getClientIp(request), 20, 15 * 60 * 1000);
  if (!ipLimit.allowed) {
    return Response.json(
      { error: "Too many verification attempts. Please try again later." },
      { status: 429, headers: { "Retry-After": String(ipLimit.retryAfterSeconds) } },
    );
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }

  const requestData = payload && typeof payload === "object"
    ? payload as Record<string, unknown>
    : {};
  const emailValue = requestData.email;
  const tokenValue = requestData.token;
  if (
    typeof emailValue !== "string"
    || !isValidEmail(emailValue.trim())
    || typeof tokenValue !== "string"
    || !/^\d{6}$/.test(tokenValue)
  ) {
    return Response.json({ error: "Enter a valid email and six-digit code." }, { status: 400 });
  }

  const email = normalizeEmail(emailValue);
  const emailLimit = checkRateLimit("manager-otp-verify-email", email, 10, 15 * 60 * 1000);
  if (!emailLimit.allowed) {
    return Response.json(
      { error: "Too many verification attempts. Please try again later." },
      { status: 429, headers: { "Retry-After": String(emailLimit.retryAfterSeconds) } },
    );
  }

  const config = getServerConfig();
  if (!config) {
    return Response.json({ error: "Authentication is not configured on the server." }, { status: 500 });
  }

  const adminClient = createAdminClient(config);
  const { role, error: accessError } = await getManagerAccountRole(adminClient, email);
  if (accessError) {
    console.error("Could not check manager or platform administrator access:", accessError);
    return Response.json({ error: "Could not verify access. Please try again later." }, { status: 500 });
  }
  if (!role) {
    return Response.json({ error: "The code is invalid, expired, or the email is not authorized." }, { status: 401 });
  }

  const authClient = createAuthClient(config);
  const { data, error } = await authClient.auth.verifyOtp({
    email,
    token: tokenValue,
    type: "email",
  });
  if (error || !data.session || !data.user?.email || normalizeEmail(data.user.email) !== email) {
    return Response.json({ error: "The code is invalid or expired. Request a new code and try again." }, { status: 401 });
  }

  const { role: currentRole, error: finalAccessError } = await getManagerAccountRole(adminClient, email);
  if (finalAccessError) {
    console.error("Could not recheck manager or platform administrator access after verification:", finalAccessError);
    return Response.json({ error: "Could not verify access. Please try again later." }, { status: 500 });
  }
  if (!currentRole) {
    return Response.json({ error: "The code is invalid, expired, or the email is not authorized." }, { status: 401 });
  }

  if (currentRole === "manager") {
    const managerSession = await registerManagerSession(adminClient, data.user.id, data.session.access_token);
    if (managerSession.error) {
      console.error("Could not register the verified manager session:", managerSession.error);
      return Response.json({ error: "Could not create a secure manager session. Request a new code and try again." }, { status: 500 });
    }
  }

  const response = NextResponse.json(
    { accessToken: data.session.access_token },
    { headers: { "Cache-Control": "no-store" } },
  );
  setAuthCookies(response, data.session);
  return response;
}
