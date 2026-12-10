import { NextResponse } from "next/server";
import {
  authAccessCookieName,
  authRefreshCookieName,
  clearAuthCookies,
  getRequestCookie,
  isSameOriginRequest,
} from "@/lib/auth-cookies";
import {
  createAdminClient,
  createAuthClient,
  getAccessTokenExpiresAt,
  getServerConfig,
  getSessionIdFromAccessToken,
} from "@/lib/manager-auth-server";
import { clearPendingRegistrationRoleCookie } from "@/lib/auth-registration";

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return Response.json({ error: "Cross-origin logout requests are not allowed." }, { status: 403 });
  }

  const config = getServerConfig();
  if (!config) {
    const response = NextResponse.json({ error: "Authentication is not configured on the server." }, { status: 500 });
    clearAuthCookies(response);
    clearPendingRegistrationRoleCookie(response);
    return response;
  }

  const accessCookie = getRequestCookie(request, authAccessCookieName);
  const refreshCookie = getRequestCookie(request, authRefreshCookieName);
  let accessToken = accessCookie;
  if (refreshCookie && (!accessToken || (getAccessTokenExpiresAt(accessToken) ?? 0) * 1000 <= Date.now() + 60_000)) {
    const authClient = createAuthClient(config);
    const { data, error } = await authClient.auth.refreshSession({ refresh_token: refreshCookie });
    if (!error && data.session) accessToken = data.session.access_token;
  }

  const adminClient = createAdminClient(config);
  const sessionId = accessToken ? getSessionIdFromAccessToken(accessToken) : null;
  let managerSessionRevoked = false;
  if (sessionId) {
    const { data, error } = await adminClient
      .from("manager_auth_sessions")
      .update({ revoked_at: new Date().toISOString() })
      .eq("session_id", sessionId)
      .is("revoked_at", null)
      .select("session_id");
    if (error) {
      console.error("Could not revoke the manager session during logout:", error);
      return Response.json({ error: "Could not securely end the session. Please try again." }, { status: 500 });
    }
    managerSessionRevoked = data.length > 0;
  }

  let signOutError: { message: string; status?: number } | null = null;
  if (accessToken) {
    const { error } = await adminClient.auth.admin.signOut(accessToken, "local");
    if (error && error.status !== 401 && error.status !== 403) signOutError = error;
  }

  if (signOutError && !managerSessionRevoked) {
    console.error("Supabase could not revoke the authenticated session:", signOutError);
    const response = NextResponse.json({ error: "Could not securely end the session. Please try again." }, { status: 502 });
    clearAuthCookies(response);
    clearPendingRegistrationRoleCookie(response);
    return response;
  }

  const response = NextResponse.json({ signedOut: true }, { headers: { "Cache-Control": "no-store" } });
  clearAuthCookies(response);
  clearPendingRegistrationRoleCookie(response);
  return response;
}
