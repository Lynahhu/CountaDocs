import { createClient, type SupabaseClient } from "@supabase/supabase-js";

let supabaseClient: SupabaseClient | null = null;

export function getSupabaseClient(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!url || !publishableKey) return null;
  if (!supabaseClient) {
    supabaseClient = createClient(url, publishableKey, {
      auth: {
        autoRefreshToken: false,
        detectSessionInUrl: false,
        persistSession: false,
      },
    });
  }

  return supabaseClient;
}

// Supabase keeps this placeholder in memory; the real refresh token stays in the HttpOnly cookie.
const serverManagedRefreshToken = "server-managed";

type LegacyBrowserSession = {
  accessToken: string;
  refreshToken: string;
};

type ServerManagedSessionRestore = {
  authenticated: boolean;
  accessToken: string | null;
  expiresAt: number | null;
  role: string | null;
  workspaces: ServerManagedWorkspace[];
};

type ServerManagedWorkspace = {
  managerId: string;
  name: string;
  role: "manager" | "accountant";
  plan: "starter" | "pro" | null;
  hasTeamAccess: boolean;
};

function unauthenticatedSessionRestore(): ServerManagedSessionRestore {
  return {
    authenticated: false,
    accessToken: null,
    expiresAt: null,
    role: null,
    workspaces: [],
  };
}

function getLegacySessionStorageKey() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!url || typeof window === "undefined") return null;

  const projectId = new URL(url).hostname.split(".")[0];
  return `sb-${projectId}-auth-token`;
}

function readLegacyBrowserSession(storageKey: string): LegacyBrowserSession | null {
  let serialized: string | null;
  try {
    serialized = window.localStorage.getItem(storageKey);
  } catch (error) {
    console.warn("Could not read the previous browser sign-in session.", error);
    return null;
  }
  if (!serialized) return null;

  let stored: unknown;
  try {
    stored = JSON.parse(serialized);
  } catch (error) {
    console.warn("Could not parse the previous browser sign-in session.", error);
    return null;
  }
  if (!stored || typeof stored !== "object") return null;

  const session = stored as Record<string, unknown>;
  if (typeof session.access_token !== "string" || typeof session.refresh_token !== "string") {
    return null;
  }

  return { accessToken: session.access_token, refreshToken: session.refresh_token };
}

function removeLegacyBrowserSession(storageKey: string | null) {
  if (!storageKey || typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(storageKey);
  } catch (error) {
    console.warn("Could not remove the migrated browser sign-in session.", error);
  }
}

export async function setServerManagedSession(client: SupabaseClient, accessToken: string) {
  const { error } = await client.auth.setSession({
    access_token: accessToken,
    refresh_token: serverManagedRefreshToken,
  });
  if (error) throw error;
}

async function applyRestoredServerSession(
  client: SupabaseClient,
  response: Response,
): Promise<ServerManagedSessionRestore> {
  if (response.status === 401) return unauthenticatedSessionRestore();
  const result = await response.json() as {
    authenticated?: unknown;
    accessToken?: unknown;
    expiresAt?: unknown;
    role?: unknown;
    workspaces?: unknown;
    error?: unknown;
  };
  if (result.authenticated === false) return unauthenticatedSessionRestore();
  if (!response.ok || typeof result.accessToken !== "string" || typeof result.role !== "string" || !Array.isArray(result.workspaces)) {
    throw new Error(typeof result.error === "string" ? result.error : "Could not restore your sign-in session.");
  }
  const workspaces = result.workspaces.filter((workspace): workspace is ServerManagedWorkspace => (
    workspace !== null
    && typeof workspace === "object"
    && "managerId" in workspace
    && typeof workspace.managerId === "string"
    && "name" in workspace
    && typeof workspace.name === "string"
    && "role" in workspace
    && (workspace.role === "manager" || workspace.role === "accountant")
    && "plan" in workspace
    && (workspace.plan === null || workspace.plan === "starter" || workspace.plan === "pro")
    && "hasTeamAccess" in workspace
    && typeof workspace.hasTeamAccess === "boolean"
  ));
  if (workspaces.length !== result.workspaces.length) {
    throw new Error("The restored workspace access list is invalid.");
  }

  const { data, error } = await client.auth.getSession();
  if (error) throw error;
  if (data.session?.access_token !== result.accessToken) {
    await setServerManagedSession(client, result.accessToken);
  }

  return {
    authenticated: true,
    accessToken: result.accessToken,
    expiresAt: typeof result.expiresAt === "number" ? result.expiresAt : null,
    role: result.role,
    workspaces,
  };
}

async function restoreServerManagedSessionUnlocked(client: SupabaseClient) {
  const storageKey = getLegacySessionStorageKey();
  const response = await fetch("/api/auth/session", {
    method: "POST",
    cache: "no-store",
    credentials: "same-origin",
    signal: AbortSignal.timeout(10_000),
  });
  const restored = await applyRestoredServerSession(client, response);
  if (restored.authenticated) {
    removeLegacyBrowserSession(storageKey);
    return restored;
  }

  if (!storageKey) return restored;
  const legacySession = readLegacyBrowserSession(storageKey);
  if (!legacySession) return restored;

  const migrationResponse = await fetch("/api/auth/session", {
    method: "POST",
    cache: "no-store",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(legacySession),
    signal: AbortSignal.timeout(10_000),
  });
  const migrated = await applyRestoredServerSession(client, migrationResponse);
  if (migrated.authenticated) removeLegacyBrowserSession(storageKey);
  return migrated;
}

export async function restoreServerManagedSession(client: SupabaseClient) {
  if (typeof navigator !== "undefined" && navigator.locks) {
    return navigator.locks.request(
      "countadocs-auth-session-restore",
      () => restoreServerManagedSessionUnlocked(client),
    );
  }
  return restoreServerManagedSessionUnlocked(client);
}

export async function getServerManagedAccessToken(client: SupabaseClient) {
  const { data: currentData, error: currentError } = await client.auth.getSession();
  if (currentError) throw currentError;
  const currentSession = currentData.session;
  if (
    currentSession?.access_token
    && typeof currentSession.expires_at === "number"
    && currentSession.expires_at * 1000 > Date.now() + 5 * 60 * 1000
  ) {
    return currentSession.access_token;
  }

  const restored = await restoreServerManagedSession(client);
  if (!restored.authenticated) return null;

  const { data, error } = await client.auth.getSession();
  if (error) throw error;
  return data.session?.access_token ?? null;
}
