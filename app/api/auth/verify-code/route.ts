import { createAuthClient, createAdminClient, getServerConfig, getAuthenticatedAccountAccess, isValidEmail, normalizeEmail, registerManagerSession } from "@/lib/manager-auth-server";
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
  const requestedRole = requestData.role ?? "manager";
  if (
    typeof emailValue !== "string"
    || !isValidEmail(emailValue.trim())
    || typeof tokenValue !== "string"
    || !/^\d{6}$/.test(tokenValue)
    || (requestedRole !== "manager" && requestedRole !== "accountant")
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
  const authClient = createAuthClient(config);
  const { data, error } = await authClient.auth.verifyOtp({
    email,
    token: tokenValue,
    type: "email",
  });
  if (error) {
    console.error("Supabase rejected a manager email code:", {
      status: error.status ?? null,
      code: error.code ?? null,
    });
    return Response.json({ error: "The code is invalid or expired. Request a new code and try again." }, { status: 401 });
  }
  if (!data.session || !data.user?.email || normalizeEmail(data.user.email) !== email) {
    console.error("Supabase email-code verification returned no matching session.");
    return Response.json({ error: "The code is invalid or expired. Request a new code and try again." }, { status: 401 });
  }

  const currentAccess = await getAuthenticatedAccountAccess(adminClient, data.user.id, email);
  if (currentAccess.error) {
    console.error("Could not recheck the account role after verification:", currentAccess.error);
    return Response.json({ error: "Could not verify access. Please try again later." }, { status: 500 });
  }
  if (
    currentAccess.role
    && currentAccess.role !== requestedRole
    && !(requestedRole === "manager" && currentAccess.role === "platform_admin")
  ) {
    return Response.json({
      error: currentAccess.role === "accountant"
        ? "This account is registered as an accountant. Choose Accountant to continue."
        : "This account is registered as a manager. Choose Manager to continue.",
    }, { status: 409 });
  }

  let role: "manager" | "accountant" | "platform_admin" = currentAccess.role ?? requestedRole;
  if (role !== "platform_admin") {
    const registration = await adminClient.rpc(
      requestedRole === "manager" ? "register_manager_account" : "register_accountant_account",
      { p_user_id: data.user.id, p_email: email },
    );
    if (registration.error) {
      console.error("Could not register the verified account role:", registration.error);
      return Response.json({
        error: requestedRole === "accountant"
          ? "Could not prepare your accountant account. Please try again."
          : "Could not create your workspace account. Please try again.",
      }, { status: 403 });
    }
    role = requestedRole;
  }

  if (role === "manager") {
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
