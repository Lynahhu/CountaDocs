import { createHmac, timingSafeEqual } from "node:crypto";
import type { SubscriptionBillingCycle, SubscriptionPlanId } from "@/lib/subscription-plans";

export const DEFAULT_GAMMALTECH_PROJECT_ID = 364;

export function getGammalTechProjectId() {
  const configuredId = (process.env.NEXT_PUBLIC_GAMMALTECH_PROJECT_ID || "").trim();
  const projectId = configuredId || String(DEFAULT_GAMMALTECH_PROJECT_ID);
  if (!/^\d+$/.test(projectId)) return null;

  const numericId = Number(projectId);
  return Number.isSafeInteger(numericId) && numericId === DEFAULT_GAMMALTECH_PROJECT_ID ? numericId : null;
}

export function createGammalTechDescription(
  plan: SubscriptionPlanId,
  billingCycle: SubscriptionBillingCycle,
) {
  const planLabel = plan === "pro" ? "Pro" : "Starter";
  const cycleLabel = billingCycle === "yearly" ? "Yearly" : "Monthly";
  return `${planLabel} Plan - ${cycleLabel}`;
}

export function parseGammalTechDescription(description: unknown) {
  if (typeof description !== "string") return null;

  const cleanMatch = /^(Starter|Pro) Plan - (Monthly|Yearly)$/i.exec(description.trim());
  if (cleanMatch) {
    return {
      plan: cleanMatch[1].toLowerCase() as SubscriptionPlanId,
      billingCycle: cleanMatch[2].toLowerCase() as SubscriptionBillingCycle,
      reference: null,
    };
  }

  const legacyMatch = /^CountaDocs (Starter|Pro) Plan - (Monthly|Yearly) \(Ref ([a-f0-9]{16})\)$/i.exec(description.trim());
  if (!legacyMatch) return null;

  return {
    plan: legacyMatch[1].toLowerCase() as SubscriptionPlanId,
    billingCycle: legacyMatch[2].toLowerCase() as SubscriptionBillingCycle,
    reference: legacyMatch[3].toLowerCase(),
  };
}

export function signGammalTechReference(reference: string, secret: string) {
  return createHmac("sha256", secret).update(reference).digest("hex");
}

export function verifyGammalTechReference(reference: string, signature: string, secret: string) {
  if (!/^[a-f0-9]{16}$/.test(reference) || !/^[a-f0-9]{64}$/.test(signature)) return false;

  const expected = createHmac("sha256", secret).update(reference).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}
