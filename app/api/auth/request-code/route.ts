import { NextResponse } from "next/server";
import {
  bootstrapInitialAdmin,
  createAuthClient,
  createAdminClient,
  getManagerAccountRole,
  getServerConfig,
  isValidEmail,
  normalizeEmail,
} from "@/lib/manager-auth-server";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { getRequestCookie, isSameOriginRequest } from "@/lib/auth-cookies";
import {
  clearPendingRegistrationRoleCookie,
  RegistrationRole,
  setPendingRegistrationRoleCookie,
} from "@/lib/auth-registration";
import {
  CHECKOUT_CLAIM_COOKIE_NAME,
  hashCheckoutClaimToken,
  isValidCheckoutClaimToken,
} from "@/lib/checkout-claim";

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return Response.json({ error: "Cross-origin authentication requests are not allowed." }, { status: 403 });
  }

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
  const roleValue = payload && typeof payload === "object"
    ? (payload as Record<string, unknown>).role
    : undefined;
  if (roleValue !== undefined && roleValue !== "manager" && roleValue !== "accountant") {
    return Response.json({ error: "Choose Manager or Accountant to create an account." }, { status: 400 });
  }
  if (typeof emailValue !== "string" || !isValidEmail(emailValue.trim())) {
    return Response.json({ error: "Enter a valid email address." }, { status: 400 });
  }

  const requestedRole = roleValue as RegistrationRole | undefined;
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

  if (requestedRole === "manager") {
    const accountRole = await getManagerAccountRole(adminClient, email);
    if (accountRole.error) {
      console.error("Could not verify the manager registration account:", accountRole.error);
      return Response.json({ error: "Could not verify manager registration. Please try again." }, { status: 500 });
    }

    if (accountRole.role !== "manager" && accountRole.role !== "platform_admin") {
      const checkoutToken = getRequestCookie(request, CHECKOUT_CLAIM_COOKIE_NAME);
      if (!isValidCheckoutClaimToken(checkoutToken)) {
        return Response.json({ error: "Complete a manager subscription checkout before creating a manager account." }, { status: 403 });
      }

      const { data: checkout, error: checkoutError } = await adminClient
        .from("workspace_subscriptions")
        .select("checkout_id")
        .eq("claim_token_hash", hashCheckoutClaimToken(checkoutToken))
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
  }

  const authClient = createAuthClient(config);
  const { error } = await authClient.auth.signInWithOtp({
    email,
    options: { shouldCreateUser: requestedRole !== undefined },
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

  const response = NextResponse.json({
    message: "A six-digit code has been requested. Check your inbox and spam folder.",
  });
  if (requestedRole) {
    setPendingRegistrationRoleCookie(response, email, requestedRole, config.serviceRoleKey);
  } else {
    clearPendingRegistrationRoleCookie(response);
  }
  return response;
}
