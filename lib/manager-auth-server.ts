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
  roles: Array<"platform_admin" | "manager" | "accountant">;
  workspaceManagerId: string | null;
  workspaces: WorkspaceAccessSummary[];
  sessionId: string | null;
  user: User;
};

export type WorkspaceAccessSummary = {
  managerId: string;
  name: string;
  role: "manager" | "accountant";
  plan: "starter" | "pro" | null;
  hasTeamAccess: boolean;
};

export type AuthenticatedAccountAccess = {
  role: "platform_admin" | "manager" | "accountant" | null;
  roles: Array<"platform_admin" | "manager" | "accountant">;
  workspaceManagerId: string | null;
  workspaces: WorkspaceAccessSummary[];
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

export async function getRequestAuthContext(
  request: Request,
): Promise<{ response: Response } | { context: RequestAuthContext }> {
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
    : { role: null, roles: [], workspaceManagerId: null, workspaces: [], error: null };
  if (accountAccess.error) {
    console.error("Could not check the authenticated account role:", accountAccess.error);
    return { response: Response.json({ error: "Could not verify access." }, { status: 500 }) };
  }

  if (accountAccess.roles.includes("manager")) {
    const sessionState = await getManagerSessionState(adminClient, user.id, sessionId);
    if (sessionState.error) {
      console.error("Could not check the authenticated manager session:", sessionState.error);
      return { response: Response.json({ error: "Could not verify the manager session." }, { status: 500 }) };
    }
    if (!sessionState.active) {
      return { response: Response.json({ error: "The manager session was revoked." }, { status: 401 }) };
    }
  }

  const url = new URL(request.url);
  const requestedManagerId = request.headers.get("x-workspace-id")?.trim()
    || url.searchParams.get("workspaceId")?.trim()
    || null;
  const requestedWorkspaceRole = request.headers.get("x-workspace-role")?.trim();
  if (
    requestedWorkspaceRole
    && requestedWorkspaceRole !== "manager"
    && requestedWorkspaceRole !== "accountant"
  ) {
    return { response: Response.json({ error: "The requested workspace role is invalid." }, { status: 400 }) };
  }
  const selectedWorkspace = requestedManagerId
    ? accountAccess.workspaces.find((workspace) =>
      workspace.managerId === requestedManagerId
      && (!requestedWorkspaceRole || workspace.role === requestedWorkspaceRole)
    )
    : null;
  if (requestedManagerId && !selectedWorkspace) {
    return { response: Response.json({ error: "You are not a member of that workspace." }, { status: 403 }) };
  }
  const defaultWorkspace = accountAccess.workspaces.find((workspace) => workspace.role === "manager")
    ?? accountAccess.workspaces[0]
    ?? null;
  const activeWorkspace = selectedWorkspace ?? defaultWorkspace;
  const activeRole: RequestAuthContext["role"] = activeWorkspace?.role ?? accountAccess.role;

  return {
    context: {
      adminClient,
      accessToken,
      role: activeRole,
      roles: accountAccess.roles,
      workspaceManagerId: activeWorkspace?.managerId ?? accountAccess.workspaceManagerId,
      workspaces: accountAccess.workspaces,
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
  const [profileResult, adminResult, managerResult, membershipResult] = await Promise.all([
    adminClient.from("profiles").select("role").eq("id", userId).maybeSingle(),
    isPlatformAdmin(adminClient, email),
    adminClient.from("manager_email_allowlist").select("email").eq("email", normalizeEmail(email)).maybeSingle(),
    adminClient.from("workspace_members").select("manager_id").eq("user_id", userId),
  ]);
  if (profileResult.error) {
    return { role: null, roles: [], workspaceManagerId: null, workspaces: [], error: profileResult.error };
  }
  if (adminResult.error) {
    return { role: null, roles: [], workspaceManagerId: null, workspaces: [], error: adminResult.error };
  }
  if (managerResult.error) {
    return { role: null, roles: [], workspaceManagerId: null, workspaces: [], error: managerResult.error };
  }
  if (membershipResult.error) {
    return { role: null, roles: [], workspaceManagerId: null, workspaces: [], error: membershipResult.error };
  }

  const hasManagerRole = Boolean(managerResult.data);
  const hasAdminRole = adminResult.allowed;
  let memberships = membershipResult.data ?? [];
  if (
    profileResult.data?.role === "accountant"
    && !hasManagerRole
    && !hasAdminRole
  ) {
    const identityResult = await adminClient.auth.admin.getUserById(userId);
    if (identityResult.error) {
      return { role: null, roles: [], workspaceManagerId: null, workspaces: [], error: identityResult.error };
    }

    const identityEmail = normalizeEmail(identityResult.data.user?.email ?? "");
    if (
      identityResult.data.user?.email_confirmed_at
      && identityEmail
      && identityEmail === normalizeEmail(email)
    ) {
      const emailPattern = identityEmail.replace(/[\\%_]/g, "\\$&");
      const clientMatchesResult = await adminClient
        .from("clients")
        .select("manager_id, email")
        .ilike("email", emailPattern)
        .limit(100);
      if (clientMatchesResult.error) {
        return { role: null, roles: [], workspaceManagerId: null, workspaces: [], error: clientMatchesResult.error };
      }

      const matchingManagerIds = Array.from(new Set(
        (clientMatchesResult.data ?? [])
          .filter((client) => normalizeEmail(client.email) === identityEmail)
          .map((client) => client.manager_id),
      ));
      if (matchingManagerIds.length > 0) {
        const managersResult = await adminClient
          .from("managers")
          .select("user_id")
          .in("user_id", matchingManagerIds)
          .limit(1000);
        if (managersResult.error) {
          return { role: null, roles: [], workspaceManagerId: null, workspaces: [], error: managersResult.error };
        }

        const existingManagerIds = new Set(memberships.map((membership) => membership.manager_id));
        const eligibleManagerIds = Array.from(new Set(
          (managersResult.data ?? []).map((manager) => manager.user_id),
        ));
        const managerIdsToLink = eligibleManagerIds.filter((managerId) => !existingManagerIds.has(managerId));
        if (managerIdsToLink.length > 0) {
          const { error: membershipInsertError } = await adminClient
            .from("workspace_members")
            .upsert(
              managerIdsToLink.map((managerId) => ({
                manager_id: managerId,
                user_id: userId,
                role: "accountant",
              })),
              { onConflict: "manager_id,user_id", ignoreDuplicates: true },
            );
          if (membershipInsertError) {
            return { role: null, roles: [], workspaceManagerId: null, workspaces: [], error: membershipInsertError };
          }
          memberships = [
            ...memberships,
            ...managerIdsToLink.map((manager_id) => ({ manager_id })),
          ];
        }
      }
    }
  }
  const hasAccountantRole = profileResult.data?.role === "accountant" || memberships.length > 0;
  const roles: AuthenticatedAccountAccess["roles"] = [];
  if (hasAdminRole) roles.push("platform_admin");
  if (hasManagerRole) roles.push("manager");
  if (hasAccountantRole) roles.push("accountant");

  const managerIds = Array.from(new Set([
    ...(hasManagerRole ? [userId] : []),
    ...memberships.map((membership) => membership.manager_id),
  ]));
  const [managerRowsResult, subscriptionRowsResult] = managerIds.length
    ? await Promise.all([
      adminClient.from("managers").select("user_id, name").in("user_id", managerIds),
      adminClient
        .from("workspace_subscriptions")
        .select("manager_id, plan, is_active, expires_at, created_at")
        .in("manager_id", managerIds)
        .eq("is_active", true)
        .gt("expires_at", new Date().toISOString())
        .order("created_at", { ascending: false }),
    ])
    : [{ data: [], error: null }, { data: [], error: null }];
  if (managerRowsResult.error) {
    return { role: null, roles, workspaceManagerId: null, workspaces: [], error: managerRowsResult.error };
  }
  if (subscriptionRowsResult.error) {
    console.error("Could not load optional workspace subscription details:", subscriptionRowsResult.error);
  }

  const managerNames = new Map<string, string>(
    (managerRowsResult.data ?? []).map((manager) => [manager.user_id, manager.name || "Manager workspace"]),
  );
  const activePlans = new Map<string, "starter" | "pro">();
  for (const subscription of subscriptionRowsResult.data ?? []) {
    if (
      typeof subscription.manager_id === "string"
      && (subscription.plan === "starter" || subscription.plan === "pro")
      && !activePlans.has(subscription.manager_id)
    ) {
      activePlans.set(subscription.manager_id, subscription.plan);
    }
  }

  const workspaces: WorkspaceAccessSummary[] = [];
  if (hasManagerRole) {
    const plan = activePlans.get(userId) ?? null;
    workspaces.push({
      managerId: userId,
      name: managerNames.get(userId) ?? "Manager workspace",
      role: "manager",
      plan,
      hasTeamAccess: true,
    });
    if (!memberships.some((membership) => membership.manager_id === userId)) {
      workspaces.push({
        managerId: userId,
        name: managerNames.get(userId) ?? "Manager workspace",
        role: "accountant",
        plan,
        hasTeamAccess: true,
      });
    }
  }
  for (const membership of memberships) {
    const managerId = membership.manager_id;
    const plan = activePlans.get(managerId) ?? null;
    workspaces.push({
      managerId,
      name: managerNames.get(managerId) ?? "Manager workspace",
      role: "accountant",
      plan,
      hasTeamAccess: true,
    });
  }

  const role = roles.includes("platform_admin")
    ? "platform_admin"
    : workspaces.some((workspace) => workspace.role === "manager")
      ? "manager"
      : roles.includes("accountant")
        ? "accountant"
        : roles.includes("manager") ? "manager" : null;
  const workspaceManagerId = workspaces.find((workspace) => workspace.role === "manager")?.managerId
    ?? workspaces[0]?.managerId
    ?? null;
  return { role, roles, workspaceManagerId, workspaces, error: null };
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
