import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";

type ServerConfig = {
  url: string;
  anonKey: string;
  serviceRoleKey: string;
};

type RequestAuthContext = {
  adminClient: SupabaseClient;
  accessToken: string;
  sessionId: string | null;
  user: User;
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

  return {
    context: {
      adminClient: createAdminClient(config),
      accessToken,
      sessionId: getSessionIdFromAccessToken(accessToken),
      user,
    } satisfies RequestAuthContext,
  };
}

export async function registerManagerSession(
  adminClient: SupabaseClient,
  userId: string,
  accessToken: string,
): Promise<{ expiresAt: string | null; error: unknown | null }> {
  const sessionId = getSessionIdFromAccessToken(accessToken);
  if (!sessionId) {
    return { expiresAt: null, error: new Error("The access token did not contain a valid session ID.") };
  }

  const { data, error } = await adminClient
    .from("manager_auth_sessions")
    .insert({ session_id: sessionId, user_id: userId })
    .select("expires_at")
    .single();

  return { expiresAt: data?.expires_at ?? null, error };
}

export async function getManagerSessionState(
  adminClient: SupabaseClient,
  userId: string,
  sessionId: string | null,
): Promise<{ active: boolean; expiresAt: string | null; error: unknown | null }> {
  if (!sessionId) return { active: false, expiresAt: null, error: null };

  const { data, error } = await adminClient
    .from("manager_auth_sessions")
    .select("expires_at, revoked_at")
    .eq("session_id", sessionId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) return { active: false, expiresAt: null, error };
  if (!data) return { active: false, expiresAt: null, error: null };

  const expiresAt = Date.parse(data.expires_at);
  if (!Number.isFinite(expiresAt)) {
    return { active: false, expiresAt: null, error: new Error("The manager session has an invalid expiry.") };
  }

  return {
    active: !data.revoked_at && expiresAt > Date.now(),
    expiresAt: data.expires_at,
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
    .gt("expires_at", revokedAt)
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
  const { allowed: isAdmin, error: adminError } = await isPlatformAdmin(adminClient, email);
  if (adminError) return { role: null, error: adminError };
  if (isAdmin) return { role: "platform_admin", error: null };

  const { data, error } = await adminClient
    .from("manager_email_allowlist")
    .select("email")
    .eq("email", normalizeEmail(email))
    .maybeSingle();

  return { role: data ? "manager" : null, error };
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

  const { data, error } = await adminClient.rpc("bootstrap_initial_manager_admin", {
    p_email: normalizeEmail(email),
  });
  return { bootstrapped: data === true, error };
}
