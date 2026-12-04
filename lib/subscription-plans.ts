export type SubscriptionPlanId = "starter" | "pro";
export type SubscriptionBillingCycle = "monthly" | "yearly";

export const SUBSCRIPTION_PLAN_PRICES_DZD: Record<
  SubscriptionPlanId,
  Record<SubscriptionBillingCycle, number>
> = {
  starter: { monthly: 1500, yearly: 15000 },
  pro: { monthly: 3500, yearly: 35000 },
};

const DZD_PER_USD = 137.17;

export function getSubscriptionAmountUsd(
  plan: SubscriptionPlanId,
  billingCycle: SubscriptionBillingCycle,
) {
  return Number((SUBSCRIPTION_PLAN_PRICES_DZD[plan][billingCycle] / DZD_PER_USD).toFixed(2));
}

export function getSubscriptionExpiryDate(start: Date, billingCycle: SubscriptionBillingCycle) {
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
