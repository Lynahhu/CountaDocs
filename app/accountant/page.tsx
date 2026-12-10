"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import WorkspaceTeam from "@/components/WorkspaceTeam";
import {
  getServerManagedAccessToken,
  getSupabaseClient,
  restoreServerManagedSession,
} from "@/lib/supabase";

type PageState = "loading" | "sign-in" | "workspace" | "error";

export default function AccountantPage() {
  const router = useRouter();
  const [pageState, setPageState] = useState<PageState>("loading");
  const [accessToken, setAccessToken] = useState("");
  const [invite] = useState(() =>
    typeof window === "undefined" ? "" : new URLSearchParams(window.location.search).get("invite") ?? ""
  );
  const [error, setError] = useState("");
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    let active = true;

    async function restoreAccountant() {
      const supabase = getSupabaseClient();
      if (!supabase) {
        setError("Supabase authentication is not configured.");
        setPageState("error");
        return;
      }

      try {
        const restored = await restoreServerManagedSession(supabase);
        if (!active) return;
        if (!restored.authenticated) {
          setPageState("sign-in");
          return;
        }

        const token = await getServerManagedAccessToken(supabase);
        if (!active) return;
        if (!token) {
          setPageState("sign-in");
          return;
        }

        const response = await fetch("/api/auth/manager-access", {
          cache: "no-store",
          headers: { Authorization: `Bearer ${token}` },
        });
        const result = await response.json() as { role?: string; error?: string };
        if (!active) return;
        if (!response.ok || result.role !== "accountant") {
          if (result.role === "manager" || result.role === "platform_admin") {
            router.replace("/");
            return;
          }
          setPageState("sign-in");
          return;
        }
        setAccessToken(token);
        setPageState("workspace");
      } catch (restoreError: unknown) {
        if (!active) return;
        setError(restoreError instanceof Error ? restoreError.message : "Could not restore the accountant session.");
        setPageState("error");
      }
    }

    void restoreAccountant();
    return () => {
      active = false;
    };
  }, [router]);

  async function signOut() {
    setSigningOut(true);
    setError("");
    try {
      const response = await fetch("/api/auth/logout", { method: "POST", cache: "no-store" });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error || "Could not securely end the session.");
      const supabase = getSupabaseClient();
      if (supabase) {
        const { error: localSignOutError } = await supabase.auth.signOut({ scope: "local" });
        if (localSignOutError) throw localSignOutError;
      }
      router.push("/");
    } catch (signOutError: unknown) {
      setError(signOutError instanceof Error ? signOutError.message : "Could not securely end the session.");
    } finally {
      setSigningOut(false);
    }
  }

  const loginUrl = invite
    ? `/?role=accountant&invite=${encodeURIComponent(invite)}`
    : "/?role=accountant";

  if (pageState === "loading") {
    return <main className="accountant-gate" aria-busy="true"><p role="status">Restoring your workspace session…</p></main>;
  }

  if (pageState === "sign-in") {
    return (
      <main className="accountant-gate">
        <section className="accountant-gate-card">
          <Link className="accountant-brand" href="/">Counta<strong>Docs</strong></Link>
          <h1>Accountant workspace</h1>
          <p>Sign in or create an accountant account to join your manager’s workspace.</p>
          {invite && <p className="team-success">An invitation code is ready to use after you sign in.</p>}
          <Link className="primary-button" href={loginUrl}>Continue as Accountant</Link>
        </section>
      </main>
    );
  }

  if (pageState === "error") {
    return (
      <main className="accountant-gate">
        <section className="accountant-gate-card">
          <Link className="accountant-brand" href="/">Counta<strong>Docs</strong></Link>
          <h1>Could not open your workspace</h1>
          <p className="team-error" role="alert">{error}</p>
          <Link className="secondary-button" href={loginUrl}>Return to sign in</Link>
        </section>
      </main>
    );
  }

  return (
    <div className="accountant-app-shell">
      <header className="accountant-topbar">
        <Link className="accountant-brand" href="/">Counta<strong>Docs</strong></Link>
        <button className="secondary-button" disabled={signingOut} onClick={() => void signOut()} type="button">
          {signingOut ? "Signing out…" : "Sign out"}
        </button>
      </header>
      <main className="accountant-main">
        <WorkspaceTeam accessToken={accessToken} role="accountant" />
      </main>
    </div>
  );
}
