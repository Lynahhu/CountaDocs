import { randomBytes } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { hashCheckoutClaimToken } from "@/lib/checkout-claim";
import { createGammalTechDescription, getGammalTechProjectId, signGammalTechReference } from "@/lib/gammaltech";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { resolveTrustedOrigin } from "@/lib/security";
import {
  CHECKOUT_CLAIM_COOKIE_MAX_AGE,
  CHECKOUT_CLAIM_COOKIE_NAME,
  CHECKOUT_CLAIM_COOKIE_PATH,
} from "@/lib/checkout-claim";
import {
  getSubscriptionAmountEur,
  getSubscriptionAmountUsd,
  type SubscriptionBillingCycle,
  type SubscriptionPlanId,
} from "@/lib/subscription-plans";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function POST(request: Request) {
  const ipLimit = checkRateLimit("checkout-international", getClientIp(request), 15, 10 * 60 * 1000);
  if (!ipLimit.allowed) {
    return NextResponse.json(
      { error: "Too many checkout attempts. Please wait a moment and try again." },
      { status: 429, headers: { "Retry-After": String(ipLimit.retryAfterSeconds) } },
    );
  }

  const projectId = getGammalTechProjectId();
  if (projectId === null) {
    return NextResponse.json({ error: "Gammal Tech project ID is invalid." }, { status: 500 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }

  if (!isRecord(payload)) {
    return NextResponse.json({ error: "Invalid checkout request." }, { status: 400 });
  }

  const planValue = payload.plan;
  const billingCycleValue = payload.billingCycle;
  if (planValue !== "starter" && planValue !== "pro") {
    return NextResponse.json({ error: "Invalid subscription plan." }, { status: 400 });
  }
  if (billingCycleValue !== "monthly" && billingCycleValue !== "yearly") {
    return NextResponse.json({ error: "Invalid billing cycle." }, { status: 400 });
  }

  const plan: SubscriptionPlanId = planValue;
  const billingCycle: SubscriptionBillingCycle = billingCycleValue;
  const currencyValue = payload.currency;
  const currency = currencyValue === "EUR" ? "EUR" : "USD";
  const amount = currency === "EUR"
    ? getSubscriptionAmountEur(plan, billingCycle)
    : getSubscriptionAmountUsd(plan, billingCycle);
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    return NextResponse.json({ error: "Subscription storage is not configured." }, { status: 500 });
  }

  const reference = randomBytes(8).toString("hex");
  const claimToken = randomBytes(32).toString("hex");
  const claimTokenHash = hashCheckoutClaimToken(claimToken);
  const description = createGammalTechDescription(plan, billingCycle);
  const callbackUrl = new URL(`${resolveTrustedOrigin(request)}/payment-success`);
  callbackUrl.searchParams.set("checkout_ref", reference);
  callbackUrl.searchParams.set("checkout_sig", signGammalTechReference(reference, serviceRoleKey));
  const checkoutUrl = new URL("https://api.gammal.tech/sdk/pay/link/");
  checkoutUrl.search = new URLSearchParams({
    pid: String(projectId),
    amount: amount.toFixed(2),
    currency,
    desc: description,
    callback: callbackUrl.toString(),
  }).toString();

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false },
  });
  const createdAt = new Date().toISOString();
  const { error: checkoutError } = await supabase
    .from("workspace_subscriptions")
    .insert({
      checkout_id: `gammaltech-pending:${reference}`,
      email: null,
      claim_token_hash: claimTokenHash,
      plan,
      billing_cycle: billingCycle,
      is_active: false,
      created_at: createdAt,
      expires_at: createdAt,
    });

  if (checkoutError) {
    console.error("Could not save the pending Gammal Tech checkout:", checkoutError);
    return NextResponse.json({ error: "Could not prepare the checkout. Please try again." }, { status: 500 });
  }

  const response = NextResponse.json(
    { checkoutUrl: checkoutUrl.toString() },
    { headers: { "Cache-Control": "no-store" } },
  );
  response.cookies.set(CHECKOUT_CLAIM_COOKIE_NAME, claimToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: CHECKOUT_CLAIM_COOKIE_PATH,
    maxAge: CHECKOUT_CLAIM_COOKIE_MAX_AGE,
  });
  return response;
}
