"use client";

import { useState, type ReactNode } from "react";
import { useLocale } from "@/lib/locale";
import { translate } from "@/lib/translations";

export default function AccountantSettingsView({
  publicWorkspaceId,
  workspaceName,
  fullName,
  email,
  recoveryPhone,
  signingOut = false,
  onSaveProfile,
  onSignOut,
  onJoinAnotherWorkspace,
  children,
}: {
  publicWorkspaceId: string;
  workspaceName: string;
  fullName: string;
  email: string;
  recoveryPhone: string;
  signingOut?: boolean;
  onSaveProfile: (values: { fullName: string; recoveryPhone: string }) => Promise<void>;
  onSignOut: () => void;
  onJoinAnotherWorkspace?: () => void;
  children?: ReactNode;
}) {
  const locale = useLocale();
  const t = (text: string) => translate(locale, text);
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
            <h2>{t("Workspace profile")}</h2>
            <p>{t("Your connected workspace and accountant details.")}</p>
          </div>
        </div>
        <div className="settings-fields">
          <label>
            {t("Public Workspace ID")}
            <input
              readOnly
              style={{ fontFamily: "monospace", fontWeight: 700, color: "#163826", background: "#F9FAFB" }}
              value={publicWorkspaceId || "WS-00001"}
            />
          </label>
          <label>
            {t("Workspace name")}
            <input readOnly value={workspaceName || "Accounting workspace"} />
          </label>
          <label>
            {t("Accountant name")}
            <input
              onChange={(event) => {
                setNameDraft(event.target.value);
                setNotice("");
                setError("");
              }}
              placeholder={t("Enter your full name")}
              value={displayedName}
            />
          </label>
          <label>
            {t("Email address")}
            <input readOnly type="email" value={email} />
          </label>
          <label>
            {t("Recovery phone number")}
            <input
              autoComplete="tel"
              onChange={(event) => {
                setPhoneDraft(event.target.value);
                setNotice("");
                setError("");
              }}
              placeholder={t("e.g. +213 555 01 23 45")}
              type="tel"
              value={displayedPhone}
            />
            <span className="settings-help">
              {t("Recovery information is demo-only and isn’t connected to account recovery yet.")}
            </span>
          </label>
          {notice && <p className="settings-notice" role="status">{t(notice)}</p>}
          {error && <p className="team-error" role="alert">{t(error)}</p>}
          <div className="settings-actions">
            <button className="primary-button" disabled={saving} onClick={() => void handleSave()} type="button">
              {t(saving ? "Saving…" : "Save changes")}
            </button>
            <button className="cancel-button" disabled={signingOut} onClick={onSignOut} type="button">
              {t(signingOut ? "Signing out…" : "Sign out")}
            </button>
            {onJoinAnotherWorkspace && (
              <button className="cancel-button" onClick={onJoinAnotherWorkspace} type="button">
                {t("Join another workspace")}
              </button>
            )}
          </div>
        </div>
      </section>

      {children}
    </div>
  );
}
