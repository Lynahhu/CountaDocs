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

type PageState = "loading" | "sign-in" | "workspace" | "switcher" | "error";
type WorkspaceOption = {
  managerId: string;
  name: string;
  role: "manager" | "accountant";
  plan: "starter" | "pro" | null;
  hasTeamAccess: boolean;
};

export default function AccountantPage() {
  const router = useRouter();
  const [pageState, setPageState] = useState<PageState>("loading");
  const [accessToken, setAccessToken] = useState("");
  const [invite] = useState(() =>
    typeof window === "undefined" ? "" : new URLSearchParams(window.location.search).get("invite") ?? ""
  );
  const [focusMessageId] = useState(() =>
    typeof window === "undefined" ? "" : new URLSearchParams(window.location.search).get("messageId") ?? ""
  );
  const [focusFileId] = useState(() =>
    typeof window === "undefined" ? "" : new URLSearchParams(window.location.search).get("fileId") ?? ""
  );
  const [workspaces, setWorkspaces] = useState<WorkspaceOption[]>([]);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [workspaceRole, setWorkspaceRole] = useState<"manager" | "accountant">("accountant");
  const [joinOnly, setJoinOnly] = useState(false);
  const [restrictedWorkspace, setRestrictedWorkspace] = useState<WorkspaceOption | null>(null);
  const [error, setError] = useState("");
  const [signingOut, setSigningOut] = useState(false);

  async function handleWorkspaceJoined(managerId: string) {
    const response = await fetch(`/api/auth/manager-access?workspaceId=${encodeURIComponent(managerId)}`, {
      cache: "no-store",
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const result = await response.json() as {
      role?: string;
      workspaces?: WorkspaceOption[];
      error?: string;
    };
    if (!response.ok || result.role !== "accountant") {
      throw new Error(result.error || "Could not verify the new workspace membership.");
    }

    const authorizedWorkspaces = Array.isArray(result.workspaces) ? result.workspaces : [];
    const selectedWorkspace = authorizedWorkspaces.find((workspace) => workspace.managerId === managerId);
    if (!selectedWorkspace) throw new Error("The new workspace membership was not confirmed.");

    setWorkspaces(authorizedWorkspaces);
    setWorkspaceId(managerId);
    setWorkspaceRole("accountant");
    setJoinOnly(false);
    setRestrictedWorkspace(selectedWorkspace.hasTeamAccess ? null : selectedWorkspace);
    setPageState("workspace");
    window.history.replaceState(null, "", `/accountant?workspaceId=${encodeURIComponent(managerId)}`);
  }

  useEffect(() => {
    let active = true;

    async function restoreAccountant() {
      const params = new URLSearchParams(window.location.search);
      const selectedWorkspaceId = params.get("workspaceId");
      const joiningInvitation = params.get("join") === "1";
      const forceSwitcher = params.get("switcher") === "1";
      const hasPendingInvite = params.has("invite");
      setJoinOnly(joiningInvitation);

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

        const accessUrl = selectedWorkspaceId
          ? `/api/auth/manager-access?workspaceId=${encodeURIComponent(selectedWorkspaceId)}`
          : "/api/auth/manager-access";
        const response = await fetch(accessUrl, {
          cache: "no-store",
          headers: { Authorization: `Bearer ${token}` },
        });
        const result = await response.json() as {
          role?: string;
          workspaces?: WorkspaceOption[];
          error?: string;
        };
        if (!active) return;
        if (!response.ok) {
          setError(result.error || "Could not verify access to this workspace.");
          setPageState(response.status === 401 ? "sign-in" : "error");
          return;
        }

        const authorizedWorkspaces = Array.isArray(result.workspaces) ? result.workspaces : [];
        setWorkspaces(authorizedWorkspaces);
        setAccessToken(token);

        if (!selectedWorkspaceId && !joiningInvitation && (forceSwitcher || authorizedWorkspaces.length > 1)) {
          setPageState("switcher");
          return;
        }

        if (joiningInvitation || hasPendingInvite) {
          setJoinOnly(true);
          setWorkspaceId(null);
          setWorkspaceRole("accountant");
          setPageState("workspace");
          return;
        }

        if (result.role === "manager") {
          router.replace("/");
          return;
        }
        if (result.role !== "accountant") {
          setPageState("sign-in");
          return;
        }

        const selectedWorkspace = authorizedWorkspaces.find((workspace) =>
          workspace.managerId === selectedWorkspaceId
        ) ?? (selectedWorkspaceId ? null : authorizedWorkspaces[0] ?? null);
        setWorkspaceId(selectedWorkspace?.managerId ?? null);
        setWorkspaceRole("accountant");
        setRestrictedWorkspace(selectedWorkspace && !selectedWorkspace.hasTeamAccess ? selectedWorkspace : null);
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
          <Link className="primary-button" href={loginUrl}>Continue</Link>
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

  if (pageState === "switcher") {
    return (
      <div className="accountant-app-shell">
        <header className="accountant-topbar">
          <Link className="accountant-brand" href="/">Counta<strong>Docs</strong></Link>
          <button className="secondary-button" disabled={signingOut} onClick={() => void signOut()} type="button">
            {signingOut ? "Signing out…" : "Sign out"}
          </button>
        </header>
        <main className="accountant-main">
          <section className="accountant-gate-card workspace-switcher">
            <h1>Choose a workspace</h1>
            <p>Only workspaces assigned to your authenticated account are shown here.</p>
            <div className="workspace-switcher-list">
              {workspaces.map((workspace) => (
                <a
                  className="workspace-switcher-option"
                  href={workspace.role === "manager"
                    ? "/"
                    : `/accountant?workspaceId=${encodeURIComponent(workspace.managerId)}`}
                  key={`${workspace.managerId}-${workspace.role}`}
                >
                  <span><strong>{workspace.name}</strong><small>{workspace.role === "manager" ? "Manager workspace" : "Accountant membership"}</small></span>
                  <span>{workspace.plan ? `${workspace.plan === "pro" ? "Pro" : "Starter"} plan` : "No active plan"}</span>
                </a>
              ))}
            </div>
            {invite && (
              <a className="secondary-button workspace-switcher-join" href={`/accountant?join=1&invite=${encodeURIComponent(invite)}`}>
                Join another workspace with this invitation
              </a>
            )}
          </section>
        </main>
      </div>
    );
  }

  return (
    <div className="accountant-app-shell">
      <header className="accountant-topbar">
        <Link className="accountant-brand" href="/">Counta<strong>Docs</strong></Link>
        {workspaces.length > 1 && !joinOnly && (
          <a className="secondary-button" href="/accountant?switcher=1">Switch workspace</a>
        )}
        <button className="secondary-button" disabled={signingOut} onClick={() => void signOut()} type="button">
          {signingOut ? "Signing out…" : "Sign out"}
        </button>
      </header>
      <main className="accountant-main">
        {error && <p className="team-error" role="alert">{error}</p>}
        {restrictedWorkspace ? (
          <section className="accountant-gate-card">
            <h1>Workspace access is paused</h1>
            <p>{restrictedWorkspace.name} needs an active Pro subscription for team access. Ask the manager to upgrade the workspace plan.</p>
          </section>
        ) : (
          <WorkspaceTeam
            accessToken={accessToken}
            joinOnly={joinOnly}
            onWorkspaceJoined={handleWorkspaceJoined}
            focusFileId={focusFileId}
            focusMessageId={focusMessageId}
            role={workspaceRole}
            workspaceId={workspaceId}
          />
        )}
      </main>
    </div>
  );
}
