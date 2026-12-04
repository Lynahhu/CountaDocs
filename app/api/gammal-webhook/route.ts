import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { getGammalTechProjectId, parseGammalTechDescription } from "@/lib/gammaltech";
import { getSubscriptionAmountUsd, getSubscriptionExpiryDate } from "@/lib/subscription-plans";

type GammalPaymentVerification = {
  valid?: unknown;
  pid?: unknown;
  amount?: unknown;
  currency?: unknown;
  desc?: unknown;
  description?: unknown;
  txn?: unknown;
  transaction_id?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function getPaymentToken(request: Request) {
  const queryToken = new URL(request.url).searchParams.get("payment_token")?.trim();
  if (queryToken) return queryToken;

  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("application/json")) {
    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return null;
    }
    return isRecord(payload) && typeof payload.payment_token === "string"
      ? payload.payment_token.trim()
      : null;
  }

  if (contentType.includes("application/x-www-form-urlencoded") || contentType.includes("text/plain")) {
    const body = new URLSearchParams(await request.text());
    return body.get("payment_token")?.trim() ?? null;
  }

  if (contentType.includes("multipart/form-data")) {
    const formData = await request.formData();
    const token = formData.get("payment_token");
    return typeof token === "string" ? token.trim() : null;
  }

  return null;
}

function getTransactionId(verification: GammalPaymentVerification) {
  const value = verification.txn ?? verification.transaction_id;
  const transactionId = typeof value === "string"
    ? value.trim()
    : typeof value === "number" && Number.isSafeInteger(value)
      ? String(value)
      : "";

  return transactionId.length > 0 && transactionId.length <= 200 && !/[\u0000-\u001f\u007f]/.test(transactionId)
    ? transactionId
    : null;
}

export async function POST(request: Request) {
  const ipLimit = checkRateLimit("gammal-payment-verify", getClientIp(request), 60, 15 * 60 * 1000);
  if (!ipLimit.allowed) {
    return NextResponse.json(
      { error: "Too many payment verification requests. Please try again later." },
      { status: 429, headers: { "Retry-After": String(ipLimit.retryAfterSeconds) } },
    );
  }

  let paymentToken: string | null;
  try {
    paymentToken = await getPaymentToken(request);
  } catch {
    return NextResponse.json({ error: "Could not read the payment verification request." }, { status: 400 });
  }
  if (!paymentToken || paymentToken.length > 4096) {
    return NextResponse.json({ error: "A valid payment_token is required." }, { status: 400 });
  }

  const projectId = getGammalTechProjectId();
  if (projectId === null) {
    return NextResponse.json({ error: "Gammal Tech project ID is invalid." }, { status: 500 });
  }

  let verificationResponse: Response;
  try {
    verificationResponse = await fetch("https://api.gammal.tech/sdk/pay/link/verify.php", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ payment_token: paymentToken }),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error: unknown) {
    console.error("Could not reach Gammal Tech payment verification:", error);
    return NextResponse.json({ error: "Payment verification is temporarily unavailable." }, { status: 502 });
  }

  let responseBody: unknown;
  try {
    responseBody = await verificationResponse.json();
  } catch {
    return NextResponse.json({ error: "Gammal Tech returned an invalid verification response." }, { status: 502 });
  }

  const verificationValue = isRecord(responseBody) && isRecord(responseBody.data)
    ? responseBody.data
    : responseBody;
  if (!verificationResponse.ok || !isRecord(verificationValue)) {
    return NextResponse.json({ error: "Gammal Tech could not verify this payment." }, { status: 502 });
  }

  const verification = verificationValue as GammalPaymentVerification;
  if (verification.valid !== true) {
    return NextResponse.json({ error: "This payment has not been verified." }, { status: 402 });
  }

  const verifiedProjectId = typeof verification.pid === "number"
    ? verification.pid
    : typeof verification.pid === "string" && /^\d+$/.test(verification.pid)
      ? Number(verification.pid)
      : NaN;
  if (verifiedProjectId !== projectId) {
    return NextResponse.json({ error: "The verified payment belongs to a different project." }, { status: 403 });
  }

  if (typeof verification.currency !== "string" || verification.currency.toUpperCase() !== "USD") {
    return NextResponse.json({ error: "The verified payment currency does not match USD." }, { status: 400 });
  }

  const metadata = parseGammalTechDescription(verification.desc ?? verification.description);
  if (!metadata) {
    return NextResponse.json({ error: "The verified payment is missing valid CountaDocs checkout metadata." }, { status: 400 });
  }

  const verifiedAmount = typeof verification.amount === "number" || typeof verification.amount === "string"
    ? Number(verification.amount)
    : NaN;
  const expectedAmount = getSubscriptionAmountUsd(metadata.plan, metadata.billingCycle);
  if (!Number.isFinite(verifiedAmount) || Math.round(verifiedAmount * 100) !== Math.round(expectedAmount * 100)) {
    return NextResponse.json({ error: "The verified payment amount does not match the selected plan." }, { status: 400 });
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    console.error("Cannot persist verified Gammal Tech payment: Supabase service role is not configured.");
    return NextResponse.json({ error: "Subscription storage is not configured." }, { status: 500 });
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false },
  });
  const transactionId = getTransactionId(verification);
  const transactionKey = createHash("sha256").update(transactionId ?? paymentToken).digest("hex");
  const checkoutId = `gammaltech:${transactionKey}`;
  const { data: pendingCheckout, error: lookupError } = await supabase
    .from("workspace_subscriptions")
    .select("checkout_id, claim_token_hash, plan, billing_cycle, is_active")
    .eq("checkout_id", `gammaltech-pending:${metadata.reference}`)
    .maybeSingle();

  if (lookupError) {
    console.error("Could not look up the verified Gammal Tech checkout:", lookupError);
    return NextResponse.json({ error: "Could not look up the verified checkout." }, { status: 500 });
  }
  if (!pendingCheckout) {
    const { data: existingPayment, error: existingPaymentError } = await supabase
      .from("workspace_subscriptions")
      .select("plan, billing_cycle, is_active")
      .eq("checkout_id", checkoutId)
      .maybeSingle();
    if (existingPaymentError) {
      console.error("Could not check for a duplicate Gammal Tech payment:", existingPaymentError);
      return NextResponse.json({ error: "Could not confirm the verified checkout." }, { status: 500 });
    }
    if (
      existingPayment?.is_active
      && existingPayment.plan === metadata.plan
      && existingPayment.billing_cycle === metadata.billingCycle
    ) {
      return NextResponse.json(
        {
          verified: true,
          plan: metadata.plan,
          billingCycle: metadata.billingCycle,
          transactionId,
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    return NextResponse.json({ error: "This payment does not match a pending CountaDocs checkout." }, { status: 404 });
  }
  if (
    pendingCheckout.plan !== metadata.plan
    || pendingCheckout.billing_cycle !== metadata.billingCycle
    || typeof pendingCheckout.claim_token_hash !== "string"
    || !/^[a-f0-9]{64}$/.test(pendingCheckout.claim_token_hash)
  ) {
    return NextResponse.json({ error: "The payment metadata does not match the pending checkout." }, { status: 400 });
  }

  const paidAt = new Date();
  const { data: activatedCheckout, error: subscriptionError } = await supabase
    .from("workspace_subscriptions")
    .update(
      {
        checkout_id: checkoutId,
        is_active: true,
        created_at: paidAt.toISOString(),
        expires_at: getSubscriptionExpiryDate(paidAt, metadata.billingCycle).toISOString(),
      })
    .eq("checkout_id", pendingCheckout.checkout_id)
    .eq("is_active", false)
    .select("checkout_id")
    .maybeSingle();

  if (subscriptionError) {
    console.error("Could not save verified Gammal Tech payment:", subscriptionError);
    return NextResponse.json({ error: "Could not save the verified subscription." }, { status: 500 });
  }
  if (!activatedCheckout) {
    const { data: currentCheckout, error: currentCheckoutError } = await supabase
      .from("workspace_subscriptions")
      .select("checkout_id, is_active")
      .eq("checkout_id", checkoutId)
      .maybeSingle();
    if (currentCheckoutError) {
      console.error("Could not confirm the Gammal Tech payment activation:", currentCheckoutError);
      return NextResponse.json({ error: "Could not confirm the verified subscription." }, { status: 500 });
    }
    if (!currentCheckout?.is_active || currentCheckout.checkout_id !== checkoutId) {
      return NextResponse.json({ error: "This checkout has already been paid with a different transaction." }, { status: 409 });
    }
  }

  return NextResponse.json(
    {
      verified: true,
      plan: metadata.plan,
      billingCycle: metadata.billingCycle,
      transactionId,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
