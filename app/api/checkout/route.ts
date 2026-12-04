import { NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { resolveTrustedOrigin } from "@/lib/security";
import {
  CHECKOUT_CLAIM_COOKIE_MAX_AGE,
  CHECKOUT_CLAIM_COOKIE_NAME,
  CHECKOUT_CLAIM_COOKIE_PATH,
} from "@/lib/checkout-claim";

const priceCache: Record<string, string> = {};

const PLAN_PRICES: Record<"starter" | "pro", { monthly: number; yearly: number }> = {
  starter: { monthly: 1500, yearly: 15000 },
  pro: { monthly: 3500, yearly: 35000 },
};

function getChargilyConfig() {
  const secretKey = (process.env.CHARGILY_SECRET_KEY || "").trim();
  let apiUrl = (process.env.CHARGILY_API_URL || "").trim().replace(/\/+$/, "");

  if (!apiUrl || apiUrl === "https://pay.chargily.net") {
    apiUrl = secretKey.startsWith("test_sk_")
      ? "https://pay.chargily.net/test/api/v2"
      : "https://pay.chargily.net/api/v2";
  } else if (!apiUrl.includes("/api/v2")) {
    apiUrl = secretKey.startsWith("test_sk_")
      ? `${apiUrl}/test/api/v2`
      : `${apiUrl}/api/v2`;
  }

  return { secretKey, apiUrl };
}

async function getOrCreatePrice(apiUrl: string, secretKey: string, planName: string, amount: number) {
  const cacheKey = `${planName}_${amount}`;
  if (priceCache[cacheKey]) {
    return priceCache[cacheKey];
  }

  // 1. Create a product in Chargily if not cached
  const productRes = await fetch(`${apiUrl}/products`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: `CountaDocs - ${planName.charAt(0).toUpperCase() + planName.slice(1)} Plan`,
      description: `CountaDocs ${planName} subscription`,
    }),
  });

  const productData = await productRes.json().catch(() => ({}));
  if (!productRes.ok || !productData.id) {
    throw new Error(productData.message || "Failed to create product in Chargily");
  }

  // 2. Create a price for this product
  const priceRes = await fetch(`${apiUrl}/prices`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      amount: amount,
      currency: "dzd",
      product_id: productData.id,
    }),
  });

  const priceData = await priceRes.json().catch(() => ({}));
  if (!priceRes.ok || !priceData.id) {
    throw new Error(priceData.message || "Failed to create price in Chargily");
  }

  priceCache[cacheKey] = priceData.id;
  return priceData.id;
}

export async function POST(request: Request) {
  try {
    const ip = getClientIp(request);
    const rate = checkRateLimit("checkout-national", ip, 15, 10 * 60 * 1000);
    if (!rate.allowed) {
      return NextResponse.json(
        { error: "Too many checkout attempts. Please wait a moment and try again." },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } }
      );
    }

    const { secretKey, apiUrl } = getChargilyConfig();

    if (!secretKey) {
      return NextResponse.json(
        { error: "Chargily secret key is missing. Please configure CHARGILY_SECRET_KEY in .env.local" },
        { status: 500 }
      );
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid request payload" }, { status: 400 });
    }

    const rawPlan = String((body as Record<string, unknown>).plan || "starter");
    const rawBilling = String((body as Record<string, unknown>).billingCycle || "monthly");
    const locale = String((body as Record<string, unknown>).locale || "fr");
    const paymentMethod = (body as Record<string, unknown>).paymentMethod === "cib" ? "cib" : "edahabia";

    if (rawPlan !== "starter" && rawPlan !== "pro") {
      return NextResponse.json({ error: "Invalid subscription plan" }, { status: 400 });
    }
    if (rawBilling !== "monthly" && rawBilling !== "yearly") {
      return NextResponse.json({ error: "Invalid billing cycle" }, { status: 400 });
    }

    const plan = rawPlan;
    const billingCycle = rawBilling;
    const planConfig = PLAN_PRICES[plan];
    const amount = billingCycle === "yearly" ? planConfig.yearly : planConfig.monthly;
    const planLabel = `${plan} (${billingCycle})`;

    const cleanOrigin = resolveTrustedOrigin(request);

    // Get or create price in Chargily
    const priceId = await getOrCreatePrice(apiUrl, secretKey, planLabel, amount);
    const claimToken = randomBytes(32).toString("hex");

    // Create checkout in Chargily with chosen payment method (edahabia or cib)
    const checkoutRes = await fetch(`${apiUrl}/checkouts`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        items: [
          {
            price: priceId,
            quantity: 1,
          },
        ],
        success_url: `${cleanOrigin}/success`,
        failure_url: `${cleanOrigin}/failure`,
        payment_method: paymentMethod,
        locale: locale === "ar" ? "ar" : locale === "fr" ? "fr" : "en",
        metadata: {
          plan,
          billingCycle,
          paymentMethod,
          claimToken,
        },
      }),
    });

    const checkoutData = await checkoutRes.json().catch(() => ({}));

    if (!checkoutRes.ok || !checkoutData.checkout_url) {
      return NextResponse.json(
        { error: checkoutData.message || "Could not generate Chargily checkout link" },
        { status: checkoutRes.status || 400 }
      );
    }

    const rawUrl = String(checkoutData.checkout_url || "");
    const checkoutUrl = rawUrl
      .replace(/^http:\/\//i, "https://")
      .replace(/pay\.chargily\.dz/i, "pay.chargily.net");

    const response = NextResponse.json({
      checkoutUrl,
      checkout_url: checkoutUrl,
      url: checkoutUrl,
    });
    response.cookies.set(CHECKOUT_CLAIM_COOKIE_NAME, claimToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: CHECKOUT_CLAIM_COOKIE_PATH,
      maxAge: CHECKOUT_CLAIM_COOKIE_MAX_AGE,
    });
    return response;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Internal Server Error";
    console.error("Chargily checkout error:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
