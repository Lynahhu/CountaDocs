import { createHash } from "node:crypto";

export const CHECKOUT_CLAIM_COOKIE_NAME = "countadocs_checkout_claim";
export const CHECKOUT_CLAIM_COOKIE_PATH = "/api/subscription/claim";
export const CHECKOUT_CLAIM_COOKIE_MAX_AGE = 60 * 60 * 24 * 7;

export function isValidCheckoutClaimToken(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
}

export function hashCheckoutClaimToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}
