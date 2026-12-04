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
  claimTokenHash: string,
) {
  return `CountaDocs|v1|${plan}|${billingCycle}|${claimTokenHash}`;
}

export function parseGammalTechDescription(description: unknown) {
  if (typeof description !== "string") return null;

  const match = /^CountaDocs\|v1\|(starter|pro)\|(monthly|yearly)\|([a-f0-9]{64})$/i.exec(description.trim());
  if (!match) return null;

  return {
    plan: match[1].toLowerCase() as SubscriptionPlanId,
    billingCycle: match[2].toLowerCase() as SubscriptionBillingCycle,
    claimTokenHash: match[3].toLowerCase(),
  };
}
