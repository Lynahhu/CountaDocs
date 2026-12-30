import {
  createAuthClient,
  createAdminClient,
  getAuthenticatedAccountAccess,
  getServerConfig,
  isValidEmail,
  normalizeEmail,
  registerManagerSession,
} from "@/lib/manager-auth-server";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { NextResponse } from "next/server";
import { getRequestCookie, isSameOriginRequest, setAuthCookies } from "@/lib/auth-cookies";
import { clearPendingRegistrationRoleCookie, getPendingRegistrationRole } from "@/lib/auth-registration";
import {
  CHECKOUT_CLAIM_COOKIE_NAME,
  hashCheckoutClaimToken,
  isValidCheckoutClaimToken,
} from "@/lib/checkout-claim";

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
  const authClient = createAuthClient(config);
  let { data, error } = await authClient.auth.verifyOtp({
    email,
    token: tokenValue,
    type: "email",
  });
  if (error) {
    for (const fallbackType of ["magiclink", "signup"] as const) {
      const fallbackResult = await authClient.auth.verifyOtp({
        email,
        token: tokenValue,
        type: fallbackType,
      });
      if (!fallbackResult.error && fallbackResult.data.session) {
        data = fallbackResult.data;
        error = null;
        break;
      }
    }
  }
  if (error) {
    console.error("Supabase rejected a manager email code:", {
      status: error.status ?? null,
      code: error.code ?? null,
      message: error.message,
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
  const registrationRole = currentAccess.role
    ? null
    : getPendingRegistrationRole(request, email, config.serviceRoleKey);
  if (!currentAccess.role && !registrationRole) {
    return Response.json({
      error: "Choose Manager or Accountant from Get started before verifying a new account.",
    }, { status: 409 });
  }

  let role: "manager" | "accountant" | "platform_admin" =
    currentAccess.role ?? registrationRole ?? "accountant";
  const subscriptionClaimRequired = !currentAccess.role && role === "manager";
  if (!currentAccess.role && role !== "platform_admin") {
    let checkoutTokenHash: string | null = null;
    if (role === "manager") {
      const checkoutToken = getRequestCookie(request, CHECKOUT_CLAIM_COOKIE_NAME);
      if (!isValidCheckoutClaimToken(checkoutToken)) {
        return Response.json({ error: "Complete a manager subscription checkout before creating a manager account." }, { status: 403 });
      }
      checkoutTokenHash = hashCheckoutClaimToken(checkoutToken);
      const { data: checkout, error: checkoutError } = await adminClient
        .from("workspace_subscriptions")
        .select("checkout_id")
        .eq("claim_token_hash", checkoutTokenHash)
        .eq("is_active", true)
        .gt("expires_at", new Date().toISOString())
        .maybeSingle();
      if (checkoutError) {
        console.error("Could not verify the manager's paid checkout:", checkoutError);
        return Response.json({ error: "Could not verify the manager subscription. Please try again." }, { status: 500 });
      }
      if (!checkout) {
        return Response.json({ error: "The manager subscription payment is not verified yet." }, { status: 403 });
      }
    }

    const registration = await adminClient.rpc(
      role === "manager" ? "register_manager_account" : "register_accountant_account",
      role === "manager"
        ? { p_user_id: data.user.id, p_email: email, p_checkout_token_hash: checkoutTokenHash }
        : { p_user_id: data.user.id, p_email: email },
    );
    if (registration.error) {
      console.error("Could not register the verified account role:", registration.error);
      return Response.json({
        error: role === "accountant"
          ? "Could not prepare your accountant account. Please try again."
          : "Could not create your workspace account. Please try again.",
      }, { status: 403 });
    }
  }

  const accountAccess = currentAccess.role
    ? currentAccess
    : await getAuthenticatedAccountAccess(adminClient, data.user.id, email);
  if (accountAccess.error) {
    console.error("Could not load the registered account permissions:", accountAccess.error);
    return Response.json({ error: "Could not verify access. Please try again later." }, { status: 500 });
  }
  role = accountAccess.role ?? role;

  if (accountAccess.roles.includes("manager")) {
    const managerSession = await registerManagerSession(adminClient, data.user.id, data.session.access_token);
    if (managerSession.error) {
      console.error("Could not register the verified manager session:", managerSession.error);
      return Response.json({ error: "Could not create a secure manager session. Request a new code and try again." }, { status: 500 });
    }
  }

  const response = NextResponse.json(
    {
      accessToken: data.session.access_token,
      role,
      roles: accountAccess.roles,
      workspaces: accountAccess.workspaces,
      workspaceManagerId: accountAccess.workspaceManagerId,
      subscriptionClaimRequired,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
  setAuthCookies(response, data.session);
  clearPendingRegistrationRoleCookie(response);
  return response;
}
