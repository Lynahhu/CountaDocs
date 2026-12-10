import type { Session } from "@supabase/supabase-js";
import { NextResponse } from "next/server";

export const authAccessCookieName = "countadocs-auth-access";
export const authRefreshCookieName = "countadocs-auth-refresh";

const persistentCookieAgeSeconds = 400 * 24 * 60 * 60;

export function getRequestCookie(request: Request, name: string) {
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) return null;

  const prefix = `${name}=`;
  const entry = cookieHeader.split(";").map((cookie) => cookie.trim()).find((cookie) => cookie.startsWith(prefix));
  if (!entry) return null;

  const value = entry.slice(prefix.length);
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function setAuthCookies(response: NextResponse, session: Pick<Session, "access_token" | "refresh_token">) {
  const options = {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
    maxAge: persistentCookieAgeSeconds,
  };

  response.cookies.set(authAccessCookieName, session.access_token, options);
  response.cookies.set(authRefreshCookieName, session.refresh_token, options);
}

export function clearAuthCookies(response: NextResponse) {
  const options = {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
    maxAge: 0,
    expires: new Date(0),
  };

  response.cookies.set(authAccessCookieName, "", options);
  response.cookies.set(authRefreshCookieName, "", options);
}

export function isSameOriginRequest(request: Request) {
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      const requestUrl = new URL(request.url);
      const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
      const host = forwardedHost || request.headers.get("host");
      if (!host) return false;
      const forwardedProtocol = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
      const protocol = forwardedProtocol || requestUrl.protocol.slice(0, -1);
      return new URL(origin).origin === new URL(`${protocol}://${host}`).origin;
    } catch {
      return false;
    }
  }

  return request.headers.get("sec-fetch-site") !== "cross-site";
}
