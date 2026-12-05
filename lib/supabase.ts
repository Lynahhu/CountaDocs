import { createClient, type SupabaseClient } from "@supabase/supabase-js";

let supabaseClient: SupabaseClient | null = null;

export function getSupabaseClient(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!url || !publishableKey) return null;
  if (!supabaseClient) {
    if (typeof window !== "undefined") {
      const projectId = new URL(url).hostname.split(".")[0];
      try {
        window.localStorage.removeItem(`sb-${projectId}-auth-token`);
      } catch (error) {
        console.warn("Could not clear the legacy browser auth token.", error);
      }
    }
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

export async function setServerManagedSession(client: SupabaseClient, accessToken: string) {
  const { error } = await client.auth.setSession({
    access_token: accessToken,
    refresh_token: serverManagedRefreshToken,
  });
  if (error) throw error;
}

async function restoreServerManagedSessionUnlocked(client: SupabaseClient) {
  const response = await fetch("/api/auth/session", {
    method: "POST",
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 401) return { authenticated: false, expiresAt: null };

  const result = await response.json() as { accessToken?: unknown; expiresAt?: unknown; error?: unknown };
  if (!response.ok || typeof result.accessToken !== "string") {
    throw new Error(typeof result.error === "string" ? result.error : "Could not restore your sign-in session.");
  }

  const { data, error } = await client.auth.getSession();
  if (error) throw error;
  if (data.session?.access_token !== result.accessToken) {
    await setServerManagedSession(client, result.accessToken);
  }

  return {
    authenticated: true,
    expiresAt: typeof result.expiresAt === "number" ? result.expiresAt : null,
  };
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
  const restored = await restoreServerManagedSession(client);
  if (!restored.authenticated) return null;

  const { data, error } = await client.auth.getSession();
  if (error) throw error;
  return data.session?.access_token ?? null;
}
