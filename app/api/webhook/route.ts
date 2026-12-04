import { NextResponse } from "next/server";
import crypto from "crypto";
import { createClient } from "@supabase/supabase-js";
import { hashCheckoutClaimToken, isValidCheckoutClaimToken } from "@/lib/checkout-claim";

function getExpiryDate(start: Date, billingCycle: "monthly" | "yearly") {
  const monthsToAdd = billingCycle === "monthly" ? 1 : 12;
  const targetMonth = start.getUTCMonth() + monthsToAdd;
  const targetYear = start.getUTCFullYear() + Math.floor(targetMonth / 12);
  const normalizedMonth = targetMonth % 12;
  const lastDayOfMonth = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
  const expiry = new Date(start);
  expiry.setUTCDate(1);
  expiry.setUTCFullYear(targetYear, normalizedMonth, 1);
  expiry.setUTCDate(Math.min(start.getUTCDate(), lastDayOfMonth));
  return expiry;
}

/**
 * Verifies Chargily webhook authenticity using HMAC-SHA256 and timing-safe comparison.
 * Rejects unsigned or tampered webhook requests.
 */
export async function POST(request: Request) {
  try {
    const signature = request.headers.get("signature")?.trim();
    const secretKey = (process.env.CHARGILY_SECRET_KEY || "").trim();

    if (!secretKey) {
      return NextResponse.json({ error: "Secret key not configured" }, { status: 500 });
    }

    if (!signature) {
      return NextResponse.json({ error: "Missing webhook signature" }, { status: 401 });
    }

    const rawBody = await request.text();
    const computedSignature = crypto
      .createHmac("sha256", secretKey)
      .update(rawBody)
      .digest("hex");

    const sigBuffer = Buffer.from(signature, "utf8");
    const expectedBuffer = Buffer.from(computedSignature, "utf8");

    if (
      sigBuffer.length !== expectedBuffer.length ||
      !crypto.timingSafeEqual(sigBuffer, expectedBuffer)
    ) {
      console.error("Invalid Chargily webhook signature");
      return NextResponse.json({ error: "Invalid signature" }, { status: 403 });
    }

    const event = JSON.parse(rawBody) as {
      type?: string;
      id?: string;
      data?: {
        id?: string;
        amount?: number;
        metadata?: Record<string, unknown>;
      };
    };
    console.log("Chargily webhook received:", event.type, event.id);

    if (event.type === "checkout.paid" && event.data) {
      const checkoutId = event.data.id?.trim();
      const metadata = event.data.metadata;
      const plan = metadata?.plan;
      const billingCycle = metadata?.billingCycle;
      const rawEmail = typeof metadata?.email === "string" ? metadata.email.trim().toLowerCase() : "";
      const email = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(rawEmail) ? rawEmail : null;
      const claimToken = isValidCheckoutClaimToken(metadata?.claimToken) ? metadata.claimToken : null;

      if (!checkoutId || (plan !== "starter" && plan !== "pro")) {
        return NextResponse.json({ error: "Paid checkout is missing valid checkout or plan metadata" }, { status: 400 });
      }
      if (billingCycle !== "monthly" && billingCycle !== "yearly") {
        return NextResponse.json({ error: "Paid checkout is missing a valid billing cycle" }, { status: 400 });
      }
      if (!email && !claimToken) {
        return NextResponse.json({ error: "Paid checkout is missing a valid account email or claim token" }, { status: 400 });
      }

      const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!supabaseUrl || !serviceRoleKey) {
        console.error("Cannot persist verified Chargily payment: Supabase service role is not configured");
        return NextResponse.json({ error: "Subscription storage is not configured" }, { status: 500 });
      }

      const supabase = createClient(supabaseUrl, serviceRoleKey, {
        auth: { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false },
      });
      const paidAt = new Date();
      const { error: subscriptionError } = await supabase
        .from("workspace_subscriptions")
        .upsert(
          {
            checkout_id: checkoutId,
            email,
            claim_token_hash: claimToken ? hashCheckoutClaimToken(claimToken) : null,
            plan,
            billing_cycle: billingCycle,
            is_active: true,
            created_at: paidAt.toISOString(),
            expires_at: getExpiryDate(paidAt, billingCycle).toISOString(),
          },
          { onConflict: "checkout_id", ignoreDuplicates: true },
        );

      if (subscriptionError) {
        console.error("Could not save verified Chargily payment:", subscriptionError);
        return NextResponse.json({ error: "Could not save the verified subscription" }, { status: 500 });
      }

      console.log(`Verified ${plan} payment saved for checkout ${checkoutId}`);
    }

    return NextResponse.json({ received: true });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Webhook error";
    console.error("Webhook processing error:", error);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
