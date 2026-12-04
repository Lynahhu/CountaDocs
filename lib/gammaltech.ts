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
  reference: string,
) {
  const planLabel = plan === "pro" ? "Pro" : "Starter";
  const cycleLabel = billingCycle === "yearly" ? "Yearly" : "Monthly";
  return `CountaDocs ${planLabel} Plan - ${cycleLabel} (Ref ${reference})`;
}

export function parseGammalTechDescription(description: unknown) {
  if (typeof description !== "string") return null;

  const match = /^CountaDocs (Starter|Pro) Plan - (Monthly|Yearly) \(Ref ([a-f0-9]{16})\)$/i.exec(description.trim());
  if (!match) return null;

  return {
    plan: match[1].toLowerCase() as SubscriptionPlanId,
    billingCycle: match[2].toLowerCase() as SubscriptionBillingCycle,
    reference: match[3].toLowerCase(),
  };
}
