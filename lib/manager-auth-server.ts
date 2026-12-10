import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";

type ServerConfig = {
  url: string;
  anonKey: string;
  serviceRoleKey: string;
};

type RequestAuthContext = {
  adminClient: SupabaseClient;
  accessToken: string;
  role: "platform_admin" | "manager" | "accountant" | null;
  workspaceManagerId: string | null;
  sessionId: string | null;
  user: User;
};

export type AuthenticatedAccountAccess = {
  role: "platform_admin" | "manager" | "accountant" | null;
  workspaceManagerId: string | null;
  error: Error | null;
};

const managerSessionUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

export function getSessionIdFromAccessToken(accessToken: string) {
  const encodedPayload = accessToken.split(".")[1];
  if (!encodedPayload) return null;

  try {
    const payload: unknown = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
    if (!payload || typeof payload !== "object") return null;
    const sessionId = (payload as Record<string, unknown>).session_id;
    return typeof sessionId === "string" && managerSessionUuidPattern.test(sessionId)
      ? sessionId
      : null;
  } catch {
    return null;
  }
}

export function getAccessTokenExpiresAt(accessToken: string) {
  const encodedPayload = accessToken.split(".")[1];
  if (!encodedPayload) return null;

  try {
    const payload: unknown = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
    if (!payload || typeof payload !== "object") return null;
    const expiresAt = (payload as Record<string, unknown>).exp;
    return typeof expiresAt === "number" && Number.isFinite(expiresAt) ? expiresAt : null;
  } catch {
    return null;
  }
}

export function isValidEmail(email: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

export function getServerConfig(): ServerConfig | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !anonKey || !serviceRoleKey) return null;
  return { url, anonKey, serviceRoleKey };
}

export function createAdminClient(config: ServerConfig) {
  return createClient(config.url, config.serviceRoleKey, {
    auth: { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false },
  });
}

export function createAuthClient(config: ServerConfig) {
  return createClient(config.url, config.anonKey, {
    auth: { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false },
  });
}

export async function getRequestAuthContext(request: Request) {
  const config = getServerConfig();
  if (!config) {
    return { response: Response.json({ error: "Authentication is not configured on the server." }, { status: 500 }) };
  }

  const accessToken = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!accessToken) {
    return { response: Response.json({ error: "Authentication is required." }, { status: 401 }) };
  }

  const authClient = createAuthClient(config);
  const { data: { user }, error } = await authClient.auth.getUser(accessToken);
  if (error || !user) {
    return { response: Response.json({ error: "The session is invalid." }, { status: 401 }) };
  }

  const adminClient = createAdminClient(config);
  const sessionId = getSessionIdFromAccessToken(accessToken);
  const accountAccess = user.email
    ? await getAuthenticatedAccountAccess(adminClient, user.id, user.email)
    : { role: null, workspaceManagerId: null, error: null };
  if (accountAccess.error) {
    console.error("Could not check the authenticated account role:", accountAccess.error);
    return { response: Response.json({ error: "Could not verify access." }, { status: 500 }) };
  }

  if (accountAccess.role === "manager") {
    const sessionState = await getManagerSessionState(adminClient, user.id, sessionId);
    if (sessionState.error) {
      console.error("Could not check the authenticated manager session:", sessionState.error);
      return { response: Response.json({ error: "Could not verify the manager session." }, { status: 500 }) };
    }
    if (!sessionState.active) {
      return { response: Response.json({ error: "The manager session was revoked." }, { status: 401 }) };
  }
  }

  return {
    context: {
      adminClient,
      accessToken,
      role: accountAccess.role,
      workspaceManagerId: accountAccess.workspaceManagerId,
      sessionId,
      user,
    } satisfies RequestAuthContext,
  };
}

export async function registerManagerSession(
  adminClient: SupabaseClient,
  userId: string,
  accessToken: string,
): Promise<{ error: unknown | null }> {
  const sessionId = getSessionIdFromAccessToken(accessToken);
  if (!sessionId) {
    return { error: new Error("The access token did not contain a valid session ID.") };
  }

  const { error } = await adminClient
    .from("manager_auth_sessions")
    .insert({ session_id: sessionId, user_id: userId });

  return { error };
}

export async function getManagerSessionState(
  adminClient: SupabaseClient,
  userId: string,
  sessionId: string | null,
): Promise<{ active: boolean; error: unknown | null }> {
  if (!sessionId) return { active: false, error: null };

  const { data, error } = await adminClient
    .from("manager_auth_sessions")
    .select("revoked_at")
    .eq("session_id", sessionId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) return { active: false, error };
  if (!data) return { active: false, error: null };

  return {
    active: !data.revoked_at,
    error: null,
  };
}

export async function findAuthUserIdByEmail(
  adminClient: SupabaseClient,
  email: string,
): Promise<{ userId: string | null; error: unknown | null }> {
  const perPage = 1000;
  const maximumPages = 100;
  const normalizedEmail = normalizeEmail(email);

  for (let page = 1; page <= maximumPages; page += 1) {
    const { data, error } = await adminClient.auth.admin.listUsers({ page, perPage });
    if (error) return { userId: null, error };

    const user = data.users.find((candidate) =>
      candidate.email && normalizeEmail(candidate.email) === normalizedEmail
    );
    if (user) return { userId: user.id, error: null };
    if (data.users.length < perPage) return { userId: null, error: null };
  }

  return { userId: null, error: new Error("The auth user search exceeded its pagination limit.") };
}

export async function revokeActiveManagerSessions(
  adminClient: SupabaseClient,
  userId: string,
  revokedBy: string,
): Promise<{ count: number; error: unknown | null }> {
  const revokedAt = new Date().toISOString();
  const { data, error } = await adminClient
    .from("manager_auth_sessions")
    .update({ revoked_at: revokedAt, revoked_by: revokedBy })
    .eq("user_id", userId)
    .is("revoked_at", null)
    .select("session_id");

  return { count: data?.length ?? 0, error };
}

export async function isManagerEmailAllowed(adminClient: SupabaseClient, email: string) {
  const { role, error } = await getManagerAccountRole(adminClient, email);
  return { allowed: role === "manager", error };
}

export async function getManagerAccountRole(
  adminClient: SupabaseClient,
  email: string,
): Promise<{ role: "platform_admin" | "manager" | null; error: Error | null }> {
  const [adminResult, managerResult] = await Promise.all([
    isPlatformAdmin(adminClient, email),
    adminClient
      .from("manager_email_allowlist")
      .select("email")
      .eq("email", normalizeEmail(email))
      .maybeSingle(),
  ]);
  const { allowed: isAdmin, error: adminError } = adminResult;
  if (adminError) return { role: null, error: adminError };
  if (isAdmin) return { role: "platform_admin", error: null };
  if (managerResult.error) return { role: null, error: managerResult.error };
  return { role: managerResult.data ? "manager" : null, error: null };
}

export async function getAuthenticatedAccountAccess(
  adminClient: SupabaseClient,
  userId: string,
  email: string,
): Promise<AuthenticatedAccountAccess> {
  const { data: profile, error: profileError } = await adminClient
    .from("profiles")
    .select("role")
    .eq("id", userId)
    .maybeSingle();
  if (profileError) return { role: null, workspaceManagerId: null, error: profileError };

  if (profile?.role === "accountant") {
    const { data: membership, error: membershipError } = await adminClient
      .from("workspace_members")
      .select("manager_id")
      .eq("user_id", userId)
      .maybeSingle();
    if (membershipError) return { role: null, workspaceManagerId: null, error: membershipError };
    return {
      role: "accountant",
      workspaceManagerId: membership?.manager_id ?? null,
      error: null,
    };
  }

  const managerAccess = await getManagerAccountRole(adminClient, email);
  if (managerAccess.error) {
    return { role: null, workspaceManagerId: null, error: managerAccess.error };
  }
  return {
    role: managerAccess.role,
    workspaceManagerId: managerAccess.role === "manager" ? userId : null,
    error: null,
  };
}

export async function isPlatformAdmin(adminClient: SupabaseClient, email: string) {
  const { data, error } = await adminClient
    .from("platform_admin_emails")
    .select("email")
    .eq("email", normalizeEmail(email))
    .maybeSingle();

  return { allowed: Boolean(data), error };
}

export async function bootstrapInitialAdmin(adminClient: SupabaseClient, email: string) {
  const bootstrapEmail = process.env.COUNTADOCS_BOOTSTRAP_ADMIN_EMAIL;
  if (!bootstrapEmail || normalizeEmail(bootstrapEmail) !== normalizeEmail(email)) return { bootstrapped: false, error: null };

  const { data: existingAdmin, error: existingAdminError } = await adminClient
    .from("platform_admin_emails")
    .select("email")
    .limit(1)
    .maybeSingle();
  if (existingAdminError) return { bootstrapped: false, error: existingAdminError };
  if (existingAdmin) return { bootstrapped: false, error: null };

  const { data, error } = await adminClient.rpc("bootstrap_initial_manager_admin", {
    p_email: normalizeEmail(email),
  });
  return { bootstrapped: data === true, error };
}
