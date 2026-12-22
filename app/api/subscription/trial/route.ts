import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { getRequestCookie, isSameOriginRequest } from "@/lib/auth-cookies";
import {
  CHECKOUT_CLAIM_COOKIE_MAX_AGE,
  CHECKOUT_CLAIM_COOKIE_NAME,
  CHECKOUT_CLAIM_COOKIE_PATH,
  hashCheckoutClaimToken,
  isValidCheckoutClaimToken,
} from "@/lib/checkout-claim";
import {
  createAdminClient,
  getManagerAccountRole,
  getServerConfig,
  isValidEmail,
  normalizeEmail,
} from "@/lib/manager-auth-server";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { STARTER_TRIAL_DURATION_MS } from "@/lib/subscription-plans";

function setClaimCookie(response: NextResponse, token: string) {
  response.cookies.set(CHECKOUT_CLAIM_COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: CHECKOUT_CLAIM_COOKIE_PATH,
    maxAge: CHECKOUT_CLAIM_COOKIE_MAX_AGE,
  });
  return response;
}

function trialResponse(token: string, expiresAt: string) {
  return setClaimCookie(
    NextResponse.json(
      { plan: "starter", isTrial: true, expiresAt },
      { headers: { "Cache-Control": "no-store" } },
    ),
    token,
  );
}

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return Response.json({ error: "Cross-origin trial requests are not allowed." }, { status: 403 });
  }

  const ipLimit = checkRateLimit("starter-trial-ip", getClientIp(request), 10, 15 * 60 * 1000);
  if (!ipLimit.allowed) {
    return Response.json(
      { error: "Too many trial requests. Please try again later." },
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
    return Response.json({ error: "Enter a valid email address to start your trial." }, { status: 400 });
  }

  const email = normalizeEmail(emailValue);
  const emailLimit = checkRateLimit("starter-trial-email", email, 3, 24 * 60 * 60 * 1000);
  if (!emailLimit.allowed) {
    return Response.json(
      { error: "A trial request was already made for this email. Please sign in or contact support." },
      { status: 429, headers: { "Retry-After": String(emailLimit.retryAfterSeconds) } },
    );
  }

  const config = getServerConfig();
  if (!config) {
    return Response.json({ error: "Subscription storage is not configured." }, { status: 500 });
  }
  const adminClient = createAdminClient(config);
  const accountRole = await getManagerAccountRole(adminClient, email);
  if (accountRole.error) {
    console.error("Could not check trial eligibility:", accountRole.error);
    return Response.json({ error: "Could not verify trial eligibility." }, { status: 500 });
  }
  if (accountRole.role) {
    return Response.json(
      {
        error: "This account already exists. Sign in and choose a paid plan instead.",
        code: "ACCOUNT_ALREADY_EXISTS",
      },
      { status: 409 },
    );
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const existingToken = getRequestCookie(request, CHECKOUT_CLAIM_COOKIE_NAME);
  if (isValidCheckoutClaimToken(existingToken)) {
    const { data: existingClaim, error } = await adminClient
      .from("workspace_subscriptions")
      .select("email, manager_id, plan, is_active, is_trial, expires_at")
      .eq("claim_token_hash", hashCheckoutClaimToken(existingToken))
      .maybeSingle();
    if (error) {
      console.error("Could not check the existing starter trial:", error);
      return Response.json({ error: "Could not verify the existing trial." }, { status: 500 });
    }
    if (existingClaim) {
      if (
        existingClaim.is_trial
        && existingClaim.plan === "starter"
        && existingClaim.email?.toLowerCase() === email
        && !existingClaim.manager_id
        && existingClaim.is_active
        && existingClaim.expires_at > nowIso
      ) {
        return trialResponse(existingToken, existingClaim.expires_at);
      }
      return Response.json(
        { error: "This browser already has a different plan checkout in progress." },
        { status: 409 },
      );
    }
  }

  const { data: previousTrial, error: previousTrialError } = await adminClient
    .from("workspace_subscriptions")
    .select("checkout_id, manager_id, expires_at")
    .eq("email", email)
    .eq("is_trial", true)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (previousTrialError) {
    console.error("Could not check prior starter trials:", previousTrialError);
    return Response.json({ error: "Could not verify trial eligibility." }, { status: 500 });
  }
  if (previousTrial?.manager_id) {
    return Response.json(
      { error: "This email has already used its free trial. Sign in or choose a paid plan." },
      { status: 409 },
    );
  }
  if (previousTrial && previousTrial.expires_at <= nowIso) {
    return Response.json(
      { error: "The free trial for this email has expired. Choose a paid plan to continue." },
      { status: 410 },
    );
  }

  const token = randomBytes(32).toString("hex");
  const tokenHash = hashCheckoutClaimToken(token);
  const expiresAt = new Date(now.getTime() + STARTER_TRIAL_DURATION_MS).toISOString();

  if (previousTrial) {
    const { data: updatedTrial, error } = await adminClient
      .from("workspace_subscriptions")
      .update({ claim_token_hash: tokenHash })
      .eq("checkout_id", previousTrial.checkout_id)
      .is("manager_id", null)
      .select("expires_at")
      .maybeSingle();
    if (error) {
      console.error("Could not renew the starter trial claim:", error);
      return Response.json({ error: "Could not resume the trial. Please try again." }, { status: 500 });
    }
    if (!updatedTrial) {
      return Response.json(
        { error: "This trial has already been linked to an account." },
        { status: 409 },
      );
    }
    return trialResponse(token, updatedTrial.expires_at);
  }

  const { error: insertError } = await adminClient
    .from("workspace_subscriptions")
    .insert({
      checkout_id: `trial:${randomBytes(16).toString("hex")}`,
      email,
      claim_token_hash: tokenHash,
      plan: "starter",
      billing_cycle: "monthly",
      is_active: true,
      is_trial: true,
      created_at: nowIso,
      expires_at: expiresAt,
    });
  if (insertError) {
    if (insertError.code === "23505") {
      return Response.json(
        { error: "This email has already started a free trial. Sign in or choose a paid plan." },
        { status: 409 },
      );
    }
    console.error("Could not start the starter trial:", insertError);
    return Response.json({ error: "Could not start the free trial. Please try again." }, { status: 500 });
  }

  return trialResponse(token, expiresAt);
}
