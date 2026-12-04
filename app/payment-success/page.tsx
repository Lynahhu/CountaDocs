"use client";

import Link from "next/link";
import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";

type VerificationState =
  | { status: "loading" }
  | { status: "success"; plan: "starter" | "pro"; billingCycle: "monthly" | "yearly"; transactionId: string | null }
  | { status: "error"; message: string };

function PaymentSuccessContent() {
  const searchParams = useSearchParams();
  const paymentToken = searchParams.get("payment_token");
  const paymentStatus = searchParams.get("status");
  const transactionHint = searchParams.get("txn");
  const checkoutReference = searchParams.get("checkout_ref");
  const checkoutSignature = searchParams.get("checkout_sig");
  const [verificationResult, setVerificationResult] = useState<{
    paymentToken: string | null;
    state: VerificationState;
  }>({ paymentToken: null, state: { status: "loading" } });

  useEffect(() => {
    if (!paymentToken || !checkoutReference || !checkoutSignature) return;

    const controller = new AbortController();

    void fetch("/api/gammal-webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        payment_token: paymentToken,
        status: paymentStatus,
        txn: transactionHint,
        reference: checkoutReference,
        signature: checkoutSignature,
      }),
      cache: "no-store",
      signal: controller.signal,
    }).then(async (response) => {
      const result = await response.json() as {
        verified?: unknown;
        plan?: unknown;
        billingCycle?: unknown;
        transactionId?: unknown;
        error?: unknown;
      };
      if (!response.ok || result.verified !== true) {
        throw new Error(typeof result.error === "string" ? result.error : "Gammal Tech could not verify this payment.");
      }
      if (
        (result.plan !== "starter" && result.plan !== "pro")
        || (result.billingCycle !== "monthly" && result.billingCycle !== "yearly")
      ) {
        throw new Error("The payment was verified, but its plan details could not be confirmed.");
      }

      setVerificationResult({ paymentToken, state: {
        status: "success",
        plan: result.plan,
        billingCycle: result.billingCycle,
        transactionId: typeof result.transactionId === "string" ? result.transactionId : null,
      } });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setVerificationResult({ paymentToken, state: {
        status: "error",
        message: error instanceof Error ? error.message : "Could not verify the payment. Please try again.",
      } });
    });

    return () => controller.abort();
  }, [paymentToken, paymentStatus, transactionHint, checkoutReference, checkoutSignature]);

  const verification = paymentToken && checkoutReference && checkoutSignature
    ? verificationResult.paymentToken === paymentToken
      ? verificationResult.state
      : { status: "loading" as const }
    : {
        status: "error" as const,
        message: paymentStatus === "failed" || paymentStatus === "cancelled"
          ? "The payment was cancelled or failed. No plan was activated."
          : !paymentToken
            ? "The payment could not be verified because its payment token is missing."
            : "The payment could not be verified because its checkout reference is missing.",
      };
  const isSuccess = verification.status === "success";
  const isError = verification.status === "error";
  const title = isSuccess
    ? "Payment verified"
    : isError
      ? "Payment not verified"
      : "Verifying your payment";
  const message = verification.status === "success"
    ? `Your ${verification.plan} plan (${verification.billingCycle}) is confirmed. Sign in or create an account to link it to your workspace.`
    : verification.status === "error"
      ? verification.message
      : "Please wait while Gammal Tech confirms your payment. This may take a few seconds.";

  return (
    <main style={{ padding: "60px 20px", textAlign: "center", fontFamily: "sans-serif", maxWidth: "600px", margin: "0 auto" }}>
      <div
        aria-live="polite"
        style={{
          width: "64px",
          height: "64px",
          borderRadius: "50%",
          backgroundColor: isSuccess ? "#E3F1E7" : isError ? "#FDECEC" : "#EEF2EF",
          color: isSuccess ? "#25865D" : isError ? "#B42318" : "#4B6358",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          margin: "0 auto 24px",
          fontSize: "32px",
        }}
      >
        {isSuccess ? "✓" : isError ? "!" : "…"}
      </div>
      <h1 style={{ fontSize: "28px", color: "#163F30", marginBottom: "12px" }}>{title}</h1>
      <p style={{ color: "#4B6358", fontSize: "16px", marginBottom: "24px", lineHeight: "1.5" }}>{message}</p>
      {verification.status === "success" && verification.transactionId && (
        <p style={{ color: "#6B7280", fontSize: "12px", marginBottom: "24px" }}>
          Transaction reference: {verification.transactionId}
        </p>
      )}
      {verification.status === "success" ? (
        <Link
          href="/?payment=success"
          style={{
            display: "inline-block",
            padding: "12px 28px",
            backgroundColor: "#25865D",
            color: "#fff",
            borderRadius: "8px",
            textDecoration: "none",
            fontWeight: 600,
            fontSize: "15px",
          }}
        >
          Continue to Workspace
        </Link>
      ) : isError ? (
        <Link href="/?payment=failed" style={{ color: "#25865D", fontWeight: 600 }}>
          Return to CountaDocs
        </Link>
      ) : null}
    </main>
  );
}

export default function PaymentSuccessPage() {
  return (
    <Suspense fallback={<main style={{ padding: "60px 20px", textAlign: "center", fontFamily: "sans-serif" }}>Verifying your payment…</main>}>
      <PaymentSuccessContent />
    </Suspense>
  );
}
