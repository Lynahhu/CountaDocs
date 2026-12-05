"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { getSupabaseClient, restoreServerManagedSession } from "@/lib/supabase";

type ManagerEmail = {
  email: string;
  createdAt: string;
};

export default function AdminPage() {
  const [accessToken, setAccessToken] = useState("");
  const [emails, setEmails] = useState<ManagerEmail[]>([]);
  const [emailInput, setEmailInput] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [signedIn, setSignedIn] = useState(false);
  const [isPlatformAdmin, setIsPlatformAdmin] = useState(false);

  async function loadEmails(token: string) {
    const response = await fetch("/api/admin/manager-emails", {
      cache: "no-store",
      headers: { Authorization: `Bearer ${token}` },
    });
    const result = await response.json() as { error?: unknown; emails?: unknown };
    if (response.status === 401 || response.status === 403) {
      setIsPlatformAdmin(false);
      setError(typeof result.error === "string" ? result.error : "Administrator access is required.");
      return;
    }
    if (!response.ok || !Array.isArray(result.emails)) {
      throw new Error(typeof result.error === "string" ? result.error : "Could not load manager accounts.");
    }
    setEmails(result.emails as ManagerEmail[]);
    setIsPlatformAdmin(true);
  }

  async function getCurrentAccessToken() {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error("Supabase is not configured.");
    const restored = await restoreServerManagedSession(supabase);
    if (!restored.authenticated) throw new Error("Your session ended. Sign in again.");
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    if (!data.session) throw new Error("Your session expired. Sign in again.");
    setAccessToken(data.session.access_token);
    return data.session.access_token;
  }

  useEffect(() => {
    let active = true;
    async function initialize() {
      const supabase = getSupabaseClient();
      if (!supabase) {
        setError("Supabase is not configured.");
        setLoading(false);
        return;
      }

      try {
        const restored = await restoreServerManagedSession(supabase);
        if (!active) return;
        if (!restored.authenticated) {
          setSignedIn(false);
          setLoading(false);
          return;
        }

        const { data, error: sessionError } = await supabase.auth.getSession();
        if (!active) return;
        if (sessionError) throw sessionError;
        if (!data.session) {
          setSignedIn(false);
          setLoading(false);
          return;
        }
        setSignedIn(true);
        setAccessToken(data.session.access_token);
        await loadEmails(data.session.access_token);
      } catch (loadError: unknown) {
        if (active) setError(loadError instanceof Error ? loadError.message : "Could not load administrator access.");
      } finally {
        if (active) setLoading(false);
      }
    }

    void initialize();
    return () => {
      active = false;
    };
  }, []);

  async function addEmail(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!accessToken || saving) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const token = await getCurrentAccessToken();
      const response = await fetch("/api/admin/manager-emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email: emailInput }),
      });
      const result = await response.json() as { error?: unknown };
      if (!response.ok) {
        setError(typeof result.error === "string" ? result.error : "Could not add that email.");
        return;
      }
      setEmailInput("");
      setNotice("Manager account record added.");
      await loadEmails(token);
    } catch (saveError: unknown) {
      setError(saveError instanceof Error ? saveError.message : "Could not add that email.");
    } finally {
      setSaving(false);
    }
  }

  async function removeEmail(email: string) {
    if (!accessToken || saving) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const token = await getCurrentAccessToken();
      const response = await fetch("/api/admin/manager-emails", {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email }),
      });
      const result = await response.json() as { error?: unknown };
      if (!response.ok) {
        setError(typeof result.error === "string" ? result.error : "Could not remove that email.");
        return;
      }
      setNotice(`${email} removed.`);
      await loadEmails(token);
    } catch (removeError: unknown) {
      setError(removeError instanceof Error ? removeError.message : "Could not remove that email.");
    } finally {
      setSaving(false);
    }
  }

  async function revokeSessions(email: string) {
    if (!accessToken || saving) return;
    if (!window.confirm(`Revoke all active sessions for ${email}? They will need a new email code to sign in again.`)) return;

    setSaving(true);
    setError("");
    setNotice("");
    try {
      const token = await getCurrentAccessToken();
      const response = await fetch("/api/admin/manager-sessions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email }),
      });
      const result = await response.json() as { error?: unknown; sessionsRevoked?: unknown };
      if (!response.ok) {
        setError(typeof result.error === "string" ? result.error : "Could not revoke manager sessions.");
        return;
      }

      const count = typeof result.sessionsRevoked === "number" ? result.sessionsRevoked : 0;
      setNotice(`${count} active ${count === 1 ? "session" : "sessions"} revoked for ${email}.`);
    } catch (revokeError: unknown) {
      setError(revokeError instanceof Error ? revokeError.message : "Could not revoke manager sessions.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <main style={{ minHeight: "100vh", background: "#F5F8F4", padding: "32px 20px", color: "#173B2A", fontFamily: "Arial, sans-serif" }}>
      <div style={{ maxWidth: 760, margin: "0 auto" }}>
        <header style={{ margin: "28px 0 24px" }}>
          <p style={{ margin: 0, color: "#668170", fontSize: 12, fontWeight: 700, letterSpacing: ".12em", textTransform: "uppercase" }}>Platform administration</p>
          <h1 style={{ margin: "8px 0", fontSize: 32 }}>Manager accounts</h1>
          <p style={{ margin: 0, color: "#627267", lineHeight: 1.6 }}>
            Any verified email can create a private manager workspace. This list tracks manager accounts; removing an account or revoking its sessions does not prevent it from signing up again.
          </p>
        </header>

        {loading ? (
          <section aria-live="polite" style={{ background: "#FFFFFF", border: "1px solid #E1E9E1", borderRadius: 16, padding: 24 }}>Loading administrator access…</section>
        ) : !signedIn ? (
          <section style={{ background: "#FFFFFF", border: "1px solid #E1E9E1", borderRadius: 16, padding: 24 }}>
            <p>Sign in with the platform administrator email to manage manager accounts.</p>
            <Link href="/" style={{ color: "#31744E" }}>Go to sign in</Link>
          </section>
        ) : !isPlatformAdmin ? (
          <section role="alert" style={{ background: "#FFFFFF", border: "1px solid #E1E9E1", borderRadius: 16, padding: 24 }}>
            <p>{error || "Administrator access is required."}</p>
            <p>Set up the initial platform administrator in the Supabase project configuration.</p>
          </section>
        ) : (
          <>
            <section style={{ background: "#FFFFFF", border: "1px solid #E1E9E1", borderRadius: 16, padding: 24, marginBottom: 18 }}>
              <h2 style={{ margin: "0 0 6px", fontSize: 18 }}>Add a manager account record</h2>
              <p style={{ margin: "0 0 18px", color: "#6A786E", fontSize: 14 }}>All manager sign-ins require email verification. Adding an address here does not grant platform administrator privileges.</p>
              <form onSubmit={addEmail} style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                <input
                  autoComplete="email"
                  aria-label="Manager email address"
                  disabled={saving}
                  onChange={(event) => setEmailInput(event.target.value)}
                  placeholder="manager@example.com"
                  required
                  style={{ flex: "1 1 280px", minWidth: 0, border: "1px solid #CBD8CD", borderRadius: 9, padding: "12px 13px", fontSize: 14 }}
                  type="email"
                  value={emailInput}
                />
                <button disabled={saving} style={{ border: 0, borderRadius: 9, background: "#28754D", color: "#FFFFFF", padding: "0 18px", fontWeight: 700, minHeight: 42, cursor: saving ? "wait" : "pointer" }} type="submit">
                  {saving ? "Please wait…" : "Add email"}
                </button>
              </form>
            </section>

            <section style={{ background: "#FFFFFF", border: "1px solid #E1E9E1", borderRadius: 16, padding: 24 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginBottom: 16 }}>
                <h2 style={{ margin: 0, fontSize: 18 }}>Manager accounts</h2>
                <span style={{ color: "#6A786E", fontSize: 13 }}>{emails.length} {emails.length === 1 ? "email" : "emails"}</span>
              </div>
              {emails.length === 0 ? (
                <p style={{ margin: 0, color: "#6A786E" }}>No manager accounts are recorded yet. They appear here after their first verified sign-in.</p>
              ) : (
                <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
                  {emails.map((entry) => (
                    <li key={entry.email} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 14, borderTop: "1px solid #EDF1ED", padding: "14px 0" }}>
                      <div style={{ minWidth: 0 }}>
                        <strong style={{ display: "block", overflowWrap: "anywhere", fontSize: 14 }}>{entry.email}</strong>
                        <span style={{ display: "block", marginTop: 4, color: "#718077", fontSize: 12 }}>
                          {`Added ${new Date(entry.createdAt).toLocaleDateString()}`}
                        </span>
                      </div>
                      <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
                        <button
                          disabled={saving}
                          onClick={() => void revokeSessions(entry.email)}
                          style={{ border: "1px solid #CBD8CD", borderRadius: 8, background: "#FFFFFF", color: "#31744E", padding: "8px 11px", cursor: saving ? "wait" : "pointer", whiteSpace: "nowrap" }}
                          type="button"
                        >
                          Revoke sessions
                        </button>
                        <button
                          disabled={saving}
                          onClick={() => void removeEmail(entry.email)}
                          style={{ border: "1px solid #E5C5C1", borderRadius: 8, background: "#FFFFFF", color: "#A13C32", padding: "8px 11px", cursor: saving ? "wait" : "pointer", whiteSpace: "nowrap" }}
                          type="button"
                        >
                          Remove
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}

        {error && isPlatformAdmin && <p role="alert" style={{ color: "#A13C32", marginTop: 16 }}>{error}</p>}
        {notice && <p role="status" style={{ color: "#28754D", marginTop: 16 }}>{notice}</p>}
      </div>
    </main>
  );
}
