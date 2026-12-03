import { NextResponse } from "next/server";
import crypto from "crypto";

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
      data?: { id?: string; amount?: number };
    };
    console.log("Chargily webhook received:", event.type, event.id);

    if (event.type === "checkout.paid" && event.data) {
      console.log(`Payment confirmed for checkout ${event.data.id}, amount: ${event.data.amount} DZD`);
    }

    return NextResponse.json({ received: true });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Webhook error";
    console.error("Webhook processing error:", error);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
