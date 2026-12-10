import { createHmac, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { getRequestCookie } from "@/lib/auth-cookies";
import { normalizeEmail } from "@/lib/manager-auth-server";

export const pendingRegistrationRoleCookieName = "countadocs-pending-registration-role";
const pendingRegistrationRoleCookiePath = "/api/auth";
const pendingRegistrationRoleMaxAge = 60 * 60;

export type RegistrationRole = "manager" | "accountant";

function signPayload(payload: string, secret: string) {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

export function setPendingRegistrationRoleCookie(
  response: NextResponse,
  email: string,
  role: RegistrationRole,
  secret: string,
) {
  const payload = Buffer.from(JSON.stringify({
    email: normalizeEmail(email),
    role,
    expiresAt: Date.now() + pendingRegistrationRoleMaxAge * 1000,
  })).toString("base64url");
  const value = `${payload}.${signPayload(payload, secret)}`;
  response.cookies.set(pendingRegistrationRoleCookieName, value, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: pendingRegistrationRoleCookiePath,
    maxAge: pendingRegistrationRoleMaxAge,
  });
}

export function clearPendingRegistrationRoleCookie(response: NextResponse) {
  response.cookies.set(pendingRegistrationRoleCookieName, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: pendingRegistrationRoleCookiePath,
    maxAge: 0,
    expires: new Date(0),
  });
}

export function getPendingRegistrationRole(
  request: Request,
  email: string,
  secret: string,
): RegistrationRole | null {
  const value = getRequestCookie(request, pendingRegistrationRoleCookieName);
  if (!value) return null;

  const [payload, signature, extra] = value.split(".");
  if (!payload || !signature || extra) return null;

  const expected = Buffer.from(signPayload(payload, secret));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;

  try {
    const parsed: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const registration = parsed as Record<string, unknown>;
    if (
      typeof registration.email !== "string"
      || normalizeEmail(registration.email) !== normalizeEmail(email)
      || typeof registration.expiresAt !== "number"
      || registration.expiresAt <= Date.now()
      || (registration.role !== "manager" && registration.role !== "accountant")
    ) {
      return null;
    }
    return registration.role;
  } catch {
    return null;
  }
}

