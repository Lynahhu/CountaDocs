import { NextResponse } from "next/server";
import {
  authAccessCookieName,
  authRefreshCookieName,
  clearAuthCookies,
  getRequestCookie,
  isSameOriginRequest,
  setAuthCookies,
} from "@/lib/auth-cookies";
import {
  createAdminClient,
  createAuthClient,
  getAccessTokenExpiresAt,
  getAuthenticatedAccountAccess,
  getManagerSessionState,
  getServerConfig,
  getSessionIdFromAccessToken,
} from "@/lib/manager-auth-server";

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return Response.json({ error: "Cross-origin session requests are not allowed." }, { status: 403 });
  }

  const config = getServerConfig();
  if (!config) {
    return Response.json({ error: "Authentication is not configured on the server." }, { status: 500 });
  }

  const cookieAccessToken = getRequestCookie(request, authAccessCookieName);
  const cookieRefreshToken = getRequestCookie(request, authRefreshCookieName);
  let legacyAccessToken: string | null = null;
  let legacyRefreshToken: string | null = null;
  if (!cookieRefreshToken && request.headers.get("content-type")?.split(";")[0] === "application/json") {
    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }

    if (payload && typeof payload === "object") {
      const session = payload as Record<string, unknown>;
      if (typeof session.accessToken === "string") legacyAccessToken = session.accessToken;
      if (typeof session.refreshToken === "string") legacyRefreshToken = session.refreshToken;
    }
  }

  const accessCookie = cookieAccessToken ?? legacyAccessToken;
  const refreshCookie = cookieRefreshToken ?? legacyRefreshToken;
  if (!refreshCookie) {
    const response = NextResponse.json({ authenticated: false, error: "No active sign-in session." });
    clearAuthCookies(response);
    return response;
  }

  const authClient = createAuthClient(config);
  let accessToken: string | null = null;
  let refreshToken = refreshCookie;
  let userEmail: string | null = null;
  let userId: string | null = null;
  const isLegacySessionMigration = !cookieRefreshToken && legacyRefreshToken !== null;

  if (accessCookie && !isLegacySessionMigration) {
    const expiresAt = getAccessTokenExpiresAt(accessCookie);
    if (expiresAt && expiresAt * 1000 > Date.now() + 5 * 60 * 1000) {
      const { data, error } = await authClient.auth.getUser(accessCookie);
      if (!error && data.user) {
        accessToken = accessCookie;
        userEmail = data.user.email ?? null;
        userId = data.user.id;
      }
    }
  }

  if (!accessToken) {
    const { data, error } = await authClient.auth.refreshSession({ refresh_token: refreshCookie });
    if (error) {
      if (error.status === 429 || (typeof error.status === "number" && error.status >= 500)) {
        return Response.json({ error: "Could not refresh the sign-in session. Please try again." }, { status: 503 });
      }
      const response = NextResponse.json({ authenticated: false, error: "The sign-in session is no longer valid." });
      clearAuthCookies(response);
      return response;
    }
    if (!data.session) {
      const response = NextResponse.json({ authenticated: false, error: "The sign-in session is no longer valid." });
      clearAuthCookies(response);
      return response;
    }

    accessToken = data.session.access_token;
    refreshToken = data.session.refresh_token;
    userEmail = data.session.user.email ?? null;
    userId = data.session.user.id;
  }

  if (!accessToken || !userId || !userEmail) {
    const response = NextResponse.json({ authenticated: false, error: "A verified email account is required." });
    clearAuthCookies(response);
    return response;
  }

  const adminClient = createAdminClient(config);
  const accountAccess = await getAuthenticatedAccountAccess(adminClient, userId, userEmail);
  const { role, roles, workspaceManagerId, workspaces } = accountAccess;
  if (accountAccess.error) {
    console.error("Could not verify access while restoring a session:", accountAccess.error);
    return Response.json({ error: "Could not verify access. Please try again." }, { status: 500 });
  }
  if (!role) {
    const response = NextResponse.json({ authenticated: false, error: "This email is no longer authorized." });
    clearAuthCookies(response);
    return response;
  }

  if (roles.includes("manager")) {
    const sessionState = await getManagerSessionState(
      adminClient,
      userId,
      getSessionIdFromAccessToken(accessToken),
    );
    if (sessionState.error) {
      console.error("Could not verify a manager session while restoring it:", sessionState.error);
      return Response.json({ error: "Could not verify the manager session." }, { status: 500 });
    }
    if (!sessionState.active) {
      const response = NextResponse.json({ error: "The manager session was revoked." }, { status: 401 });
      clearAuthCookies(response);
      return response;
    }
  }

  const response = NextResponse.json(
    {
      accessToken,
      expiresAt: getAccessTokenExpiresAt(accessToken),
      role,
      roles,
      workspaceManagerId,
      workspaces,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
  setAuthCookies(response, { access_token: accessToken, refresh_token: refreshToken });
  return response;
}
