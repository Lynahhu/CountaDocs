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

function saveNotificationPreference(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch (storageError: unknown) {
    console.warn("Could not save the workspace notification preference:", storageError);
  }
}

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
  const [iosInstallRequired, setIosInstallRequired] = useState(false);
  const requiresIosInstall = typeof window !== "undefined"
    && (
      /iPad|iPhone|iPod/.test(navigator.userAgent)
      || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
    )
    && !window.matchMedia("(display-mode: standalone)").matches
    && !("standalone" in navigator && navigator.standalone === true);

  const getAccessToken = useCallback(async () => {
    const supabase = getSupabaseClient();
    return supabase ? await getServerManagedAccessToken(supabase) : accessToken;
  }, [accessToken]);

  useEffect(() => {
    if (!workspaceId) return;
    let active = true;
    const preferenceKey = `countadocs-push-opt-in:${role}:${workspaceId}`;

    void (async () => {
      try {
        if (requiresIosInstall) {
          let preference: string | null = null;
          try {
            preference = window.localStorage.getItem(preferenceKey);
          } catch (storageError: unknown) {
            console.warn("Could not read the workspace notification preference:", storageError);
          }
          await Promise.resolve();
          if (active && !preference) {
            saveNotificationPreference(preferenceKey, "prompted");
            setIosInstallRequired(true);
            setOpen(true);
          }
          return;
        }
        if (!isBrowserPushSupported() || Notification.permission === "denied") return;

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
          saveNotificationPreference(preferenceKey, "prompted");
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
  }, [getAccessToken, requiresIosInstall, role, workspaceId]);

  function recordPreference(value: "enabled" | "dismissed") {
    saveNotificationPreference(`countadocs-push-opt-in:${role}:${workspaceId}`, value);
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
        <h2 id="workspace-push-prompt-title">
          {t(iosInstallRequired ? "Install CountaDocs to receive notifications" : "CountaDocs wants to enable notifications")}
        </h2>
        <p>
          {t(iosInstallRequired
            ? "On iPhone or iPad, open this site in Safari, tap Share, then Add to Home Screen. Open the installed app and enable notifications. iOS 16.4 or later is required."
            : "Get workspace updates even when you are away. You can change this anytime in Settings.")}
        </p>
        {error && <p className="team-error" role="alert">{t(error)}</p>}
        <div className="workspace-push-prompt-actions">
          <button className="cancel-button" disabled={busy} onClick={() => recordPreference("dismissed")} type="button">
            {t("Not now")}
          </button>
          {!iosInstallRequired && (
            <button className="primary-button" disabled={busy} onClick={() => void enableNotifications()} type="button">
              {t(busy ? "Enabling…" : "Enable notifications")}
            </button>
          )}
        </div>
      </section>
    </div>,
    document.body,
  );
}
