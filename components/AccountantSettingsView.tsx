"use client";

import { useState, type ReactNode } from "react";
import WorkspaceAccessPanel from "@/components/WorkspaceAccessPanel";

export default function AccountantSettingsView({
  publicWorkspaceId,
  workspaceName,
  fullName,
  email,
  recoveryPhone,
  accessCode,
  qrCode,
  accessLoading = false,
  accessError = "",
  signingOut = false,
  onSaveProfile,
  onSignOut,
  onSwitchWorkspace,
  children,
}: {
  publicWorkspaceId: string;
  workspaceName: string;
  fullName: string;
  email: string;
  recoveryPhone: string;
  accessCode: string;
  qrCode: string;
  accessLoading?: boolean;
  accessError?: string;
  signingOut?: boolean;
  onSaveProfile: (values: { fullName: string; recoveryPhone: string }) => Promise<void>;
  onSignOut: () => void;
  onSwitchWorkspace?: () => void;
  children?: ReactNode;
}) {
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [phoneDraft, setPhoneDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const displayedName = nameDraft ?? fullName;
  const displayedPhone = phoneDraft ?? recoveryPhone;

  async function handleSave() {
    if (saving) return;
    setSaving(true);
    setNotice("");
    setError("");
    try {
      await onSaveProfile({
        fullName: displayedName.trim() || fullName,
        recoveryPhone: displayedPhone.trim(),
      });
      setNameDraft(null);
      setPhoneDraft(null);
      setNotice("Changes saved.");
    } catch (saveError: unknown) {
      setError(saveError instanceof Error ? saveError.message : "Could not save your settings.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="accountant-settings-stack">
      <section className="content-card settings-card workspace-profile-card">
        <div className="card-heading">
          <div>
            <h2>Workspace profile</h2>
            <p>Your connected workspace and accountant details.</p>
          </div>
        </div>
        <div className="settings-fields">
          <label>
            Public Workspace ID
            <input
              readOnly
              style={{ fontFamily: "monospace", fontWeight: 700, color: "#163826", background: "#F9FAFB" }}
              value={publicWorkspaceId || "WS-00001"}
            />
          </label>
          <label>
            Workspace name
            <input readOnly value={workspaceName || "Accounting workspace"} />
          </label>
          <label>
            Accountant name
            <input
              onChange={(event) => {
                setNameDraft(event.target.value);
                setNotice("");
                setError("");
              }}
              placeholder="Enter your full name"
              value={displayedName}
            />
          </label>
          <label>
            Email address
            <input readOnly type="email" value={email} />
          </label>
          <label>
            Recovery phone number
            <input
              autoComplete="tel"
              onChange={(event) => {
                setPhoneDraft(event.target.value);
                setNotice("");
                setError("");
              }}
              placeholder="e.g. +213 555 01 23 45"
              type="tel"
              value={displayedPhone}
            />
            <span className="settings-help">
              Recovery information is demo-only and isn’t connected to account recovery yet.
            </span>
          </label>
          {notice && <p className="settings-notice" role="status">{notice}</p>}
          {error && <p className="team-error" role="alert">{error}</p>}
          <div className="settings-actions">
            <button className="primary-button" disabled={saving} onClick={() => void handleSave()} type="button">
              {saving ? "Saving…" : "Save changes"}
            </button>
            <button className="cancel-button" disabled={signingOut} onClick={onSignOut} type="button">
              {signingOut ? "Signing out…" : "Sign out"}
            </button>
            {onSwitchWorkspace && (
              <button className="cancel-button" onClick={onSwitchWorkspace} type="button">
                Switch workspace
              </button>
            )}
          </div>
        </div>
      </section>

      <section className="content-card settings-card" style={{ marginTop: "20px" }}>
        <div className="card-heading">
          <div>
            <h2>Workspace Access Password &amp; QR Code</h2>
          </div>
        </div>
        <div style={{ padding: "20px", textAlign: "center" }}>
          <WorkspaceAccessPanel
            accessCode={accessCode}
            error={accessError}
            loading={accessLoading}
            publicWorkspaceId={publicWorkspaceId}
            qrCode={qrCode}
            qrSize={185}
          />
        </div>
      </section>

      {children}
    </div>
  );
}
