import { NextResponse } from "next/server";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { resolveTrustedOrigin } from "@/lib/security";

const PLAN_PRICES_DZD: Record<"starter" | "pro", { monthly: number; yearly: number }> = {
  starter: { monthly: 1500, yearly: 15000 },
  pro: { monthly: 3500, yearly: 35000 },
};

const DZD_TO_USD = 137.17;
const DZD_TO_EUR = 150.79;
const ALLOWED_CURRENCIES = new Set(["USD", "EUR"]);
const ALLOWED_CARDS = new Set(["visa", "mastercard", "applepay"]);

export async function POST(request: Request) {
  try {
    const ip = getClientIp(request);
    const rate = checkRateLimit("checkout-intl", ip, 15, 10 * 60 * 1000);
    if (!rate.allowed) {
      return NextResponse.json(
        { error: "Too many checkout attempts. Please wait a moment and try again." },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } }
      );
    }

    const projectId = (process.env.NEXT_PUBLIC_GAMMALTECH_PROJECT_ID || "").trim();
    if (!projectId) {
      return NextResponse.json(
        { error: "International payment gateway is not configured." },
        { status: 500 }
      );
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid request payload" }, { status: 400 });
    }

    const rawPlan = String((body as Record<string, unknown>).plan || "starter");
    const rawBilling = String((body as Record<string, unknown>).billingCycle || "monthly");
    const rawCurrency = String((body as Record<string, unknown>).currency || "USD").toUpperCase();
    const rawCard = String((body as Record<string, unknown>).card || "visa").toLowerCase();

    if (rawPlan !== "starter" && rawPlan !== "pro") {
      return NextResponse.json({ error: "Invalid subscription plan" }, { status: 400 });
    }
    if (rawBilling !== "monthly" && rawBilling !== "yearly") {
      return NextResponse.json({ error: "Invalid billing cycle" }, { status: 400 });
    }
    if (!ALLOWED_CURRENCIES.has(rawCurrency)) {
      return NextResponse.json({ error: "Unsupported currency" }, { status: 400 });
    }
    if (!ALLOWED_CARDS.has(rawCard)) {
      return NextResponse.json({ error: "Unsupported card type" }, { status: 400 });
    }

    const planConfig = PLAN_PRICES_DZD[rawPlan];
    const amountDZD = rawBilling === "yearly" ? planConfig.yearly : planConfig.monthly;
    const rateFactor = rawCurrency === "EUR" ? DZD_TO_EUR : DZD_TO_USD;
    const amountConverted = Math.round((amountDZD / rateFactor) * 100) / 100;

    const planLabel = `CountaDocs ${rawPlan.charAt(0).toUpperCase() + rawPlan.slice(1)} (${rawBilling})`;
    const trustedOrigin = resolveTrustedOrigin(request);

    const params = new URLSearchParams({
      pid: projectId,
      amount: amountConverted.toString(),
      desc: planLabel,
      currency: rawCurrency,
      callback: `${trustedOrigin}/success`,
    });

    const checkoutUrl = `https://api.gammal.tech/sdk/pay/link/?${params.toString()}`;

    return NextResponse.json({
      checkoutUrl,
      checkout_url: checkoutUrl,
      url: checkoutUrl,
      amount: amountConverted,
      currency: rawCurrency,
      card: rawCard,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Internal Server Error";
    console.error("Gammal Tech checkout error:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
