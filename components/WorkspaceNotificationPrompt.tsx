"use client";

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useLocale } from "@/lib/locale";
import { translate } from "@/lib/translations";
import {
  enableWorkspacePushNotifications,
  isBrowserPushSupported,
  loadWorkspacePushStatus,
} from "@/lib/workspace-push-client";
import { getServerManagedAccessToken, getSupabaseClient } from "@/lib/supabase";

type WorkspaceRole = "manager" | "accountant";

export default function WorkspaceNotificationPrompt({
  role,
  workspaceId,
  accessToken = "",
}: {
  role: WorkspaceRole;
  workspaceId?: string | null;
  accessToken?: string;
}) {
  const locale = useLocale();
  const t = (text: string) => translate(locale, text);
  const [open, setOpen] = useState(false);
  const [vapidPublicKey, setVapidPublicKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const getAccessToken = useCallback(async () => {
    const supabase = getSupabaseClient();
    return supabase ? await getServerManagedAccessToken(supabase) : accessToken;
  }, [accessToken]);

  useEffect(() => {
    if (!workspaceId || !isBrowserPushSupported() || Notification.permission === "denied") return;
    let active = true;
    const preferenceKey = `countadocs-push-opt-in:${role}:${workspaceId}`;

    void (async () => {
      try {
        const token = await getAccessToken();
        if (!token) return;
        const headers = {
          Authorization: `Bearer ${token}`,
          "x-workspace-id": workspaceId,
          "x-workspace-role": role,
        };
        const status = await loadWorkspacePushStatus(headers);
        if (!active) return;
        if (status.enabled) {
          try {
            window.localStorage.setItem(preferenceKey, "enabled");
          } catch (storageError: unknown) {
            console.warn("Could not save the workspace notification preference:", storageError);
          }
          return;
        }
        if (!status.pushAvailable || !status.vapidPublicKey) return;

        let preference: string | null = null;
        try {
          preference = window.localStorage.getItem(preferenceKey);
        } catch (storageError: unknown) {
          console.warn("Could not read the workspace notification preference:", storageError);
        }
        if (active && !preference) {
          setVapidPublicKey(status.vapidPublicKey);
          setOpen(true);
        }
      } catch (statusError: unknown) {
        console.error("Could not check the workspace notification preference:", statusError);
      }
    })();

    return () => {
      active = false;
    };
  }, [getAccessToken, role, workspaceId]);

  function recordPreference(value: "enabled" | "dismissed") {
    try {
      window.localStorage.setItem(`countadocs-push-opt-in:${role}:${workspaceId}`, value);
    } catch (storageError: unknown) {
      console.warn("Could not save the workspace notification preference:", storageError);
    }
    setOpen(false);
  }

  async function enableNotifications() {
    if (busy || !workspaceId) return;
    setBusy(true);
    setError("");
    try {
      const token = await getAccessToken();
      if (!token) throw new Error("Sign in again to enable workspace notifications.");
      const endpoint = await enableWorkspacePushNotifications({
        Authorization: `Bearer ${token}`,
        "x-workspace-id": workspaceId,
        "x-workspace-role": role,
      }, vapidPublicKey);
      if (!endpoint) throw new Error("Could not enable push notifications.");
      recordPreference("enabled");
    } catch (enableError: unknown) {
      setError(enableError instanceof Error ? enableError.message : "Could not enable push notifications.");
    } finally {
      setBusy(false);
    }
  }

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div className="modal-backdrop workspace-push-prompt-backdrop">
      <section
        aria-labelledby="workspace-push-prompt-title"
        aria-modal="true"
        className="workspace-push-prompt"
        dir={locale === "ar" ? "rtl" : "ltr"}
        lang={locale}
        role="dialog"
      >
        <h2 id="workspace-push-prompt-title">{t("CountaDocs wants to enable notifications")}</h2>
        <p>{t("Get workspace updates even when you are away. You can change this anytime in Settings.")}</p>
        {error && <p className="team-error" role="alert">{t(error)}</p>}
        <div className="workspace-push-prompt-actions">
          <button className="cancel-button" disabled={busy} onClick={() => recordPreference("dismissed")} type="button">
            {t("Not now")}
          </button>
          <button className="primary-button" disabled={busy} onClick={() => void enableNotifications()} type="button">
            {t(busy ? "Enabling…" : "Enable notifications")}
          </button>
        </div>
      </section>
    </div>,
    document.body,
  );
}
