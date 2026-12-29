"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { useLocale } from "@/lib/locale";
import { translate } from "@/lib/translations";
import { getWorkspaceSoundPreferenceKey } from "@/lib/workspace-notifications";
import {
  disableWorkspacePushNotifications,
  enableWorkspacePushNotifications,
  isBrowserPushSupported,
  loadWorkspacePushStatus,
  setWorkspacePushPreference,
} from "@/lib/workspace-push-client";

type WorkspaceRole = "manager" | "accountant";

type WorkspaceNotificationSettingsProps = {
  accessToken: string;
  role: WorkspaceRole;
  workspaceId: string | null | undefined;
  soundEnabled: boolean;
  onSoundEnabledChange: (enabled: boolean) => void;
  customSound?: string;
  onCustomSoundChange?: (sound: string) => void;
  className?: string;
  style?: CSSProperties;
};

export default function WorkspaceNotificationSettings({
  accessToken,
  role,
  workspaceId,
  soundEnabled,
  onSoundEnabledChange,
  customSound,
  onCustomSoundChange,
  className = "content-card settings-card workspace-notifications-card",
  style,
}: WorkspaceNotificationSettingsProps) {
  const locale = useLocale();
  const t = useCallback((text: string) => translate(locale, text), [locale]);
  const [pushAvailable, setPushAvailable] = useState(false);
  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushPermission, setPushPermission] = useState<NotificationPermission | "unsupported">("default");
  const [pushPublicKey, setPushPublicKey] = useState("");
  const [pushEndpoint, setPushEndpoint] = useState("");
  const [pushSubscriptionKnown, setPushSubscriptionKnown] = useState(false);
  const [pushStatusResolved, setPushStatusResolved] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushTestBusy, setPushTestBusy] = useState(false);
  const [pushTestResult, setPushTestResult] = useState("");
  const [error, setError] = useState("");
  const autoEnableAttempted = useRef(new Set<string>());
  const pushActionInFlight = useRef(false);
  const pushStatusRevision = useRef(0);
  const headers = useMemo(() => {
    const workspaceHeaders: Record<string, string> = {};
    if (accessToken) workspaceHeaders.Authorization = `Bearer ${accessToken}`;
    if (workspaceId) workspaceHeaders["x-workspace-id"] = workspaceId;
    workspaceHeaders["x-workspace-role"] = role;
    return workspaceHeaders;
  }, [accessToken, role, workspaceId]);

  useEffect(() => {
    if (!accessToken || !workspaceId) {
      return;
    }
    let active = true;
    let statusRequestInFlight = false;
    let focusRefreshTimer: number | null = null;
    const refreshPushStatus = async () => {
      if (statusRequestInFlight || pushActionInFlight.current) return;
      statusRequestInFlight = true;
      const revision = pushStatusRevision.current;
      try {
        let status = await loadWorkspacePushStatus(headers);
        if (!active || revision !== pushStatusRevision.current || pushActionInFlight.current) return;
        let statusError = "";
        const preferenceKey = `countadocs-push-opt-in:${role}:${workspaceId}`;
        let explicitlyDismissed = false;
        try {
          explicitlyDismissed = window.localStorage.getItem(preferenceKey) === "dismissed";
        } catch (storageError: unknown) {
          console.warn("Could not read the workspace push preference:", storageError);
          explicitlyDismissed = true;
        }
        if (explicitlyDismissed) {
          if (status.pushEnabled) {
            pushActionInFlight.current = true;
            setPushBusy(true);
            try {
              await setWorkspacePushPreference(headers, false);
              status = { ...status, pushEnabled: false, enabled: false };
              try {
                window.localStorage.setItem(preferenceKey, "disabled");
              } catch (storageError: unknown) {
                console.warn("Could not migrate the workspace push preference:", storageError);
              }
            } catch (preferenceError: unknown) {
              statusError = preferenceError instanceof Error
                ? preferenceError.message
                : "Could not save the Push alerts preference.";
            } finally {
              pushActionInFlight.current = false;
              if (active) setPushBusy(false);
            }
          } else {
            try {
              window.localStorage.setItem(preferenceKey, "disabled");
            } catch (storageError: unknown) {
              console.warn("Could not migrate the workspace push preference:", storageError);
            }
          }
        }
        if (!active || revision !== pushStatusRevision.current) return;
        const autoEnableKey = `${role}:${workspaceId}`;
        if (
          status.pushEnabled
          && !status.enabled
          && status.pushAvailable
          && status.vapidPublicKey
          && status.permission === "granted"
          && isBrowserPushSupported()
          && !explicitlyDismissed
          && !autoEnableAttempted.current.has(autoEnableKey)
        ) {
          autoEnableAttempted.current.add(autoEnableKey);
          pushActionInFlight.current = true;
          setPushBusy(true);
          try {
            const endpoint = await enableWorkspacePushNotifications(
              headers,
              status.vapidPublicKey,
              Boolean(status.endpoint && !status.endpointKnown),
            );
            status = {
              ...status,
              enabled: true,
              endpoint,
              endpointKnown: true,
              permission: Notification.permission,
            };
            try {
              window.localStorage.setItem(preferenceKey, "enabled");
            } catch (storageError: unknown) {
              console.warn("Could not save the workspace push preference:", storageError);
            }
          } catch (enableError: unknown) {
            statusError = enableError instanceof Error
              ? enableError.message
              : "Could not enable push notifications.";
          } finally {
            pushActionInFlight.current = false;
            if (active) setPushBusy(false);
          }
        }
        if (!active || revision !== pushStatusRevision.current) return;
        setPushEnabled(status.enabled);
        setPushAvailable(status.pushAvailable);
        setPushPermission(status.permission);
        setPushPublicKey(status.vapidPublicKey);
        setPushEndpoint(status.endpoint);
        setPushSubscriptionKnown(status.endpointKnown);
        setPushStatusResolved(true);
        setError(statusError);
      } catch (statusError: unknown) {
        if (active) {
          setError(
            statusError instanceof DOMException && statusError.name === "TimeoutError"
              ? "Could not check push alerts. Please try again."
              : statusError instanceof Error
                ? statusError.message
                : "Could not load push notification settings.",
          );
        }
      } finally {
        statusRequestInFlight = false;
      }
    };
    const refreshWhenVisible = () => {
      if (document.visibilityState !== "visible" || focusRefreshTimer !== null) return;
      focusRefreshTimer = window.setTimeout(() => {
        focusRefreshTimer = null;
        void refreshPushStatus();
      }, 250);
    };
    void refreshPushStatus();
    window.addEventListener("focus", refreshWhenVisible);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      active = false;
      if (focusRefreshTimer !== null) window.clearTimeout(focusRefreshTimer);
      window.removeEventListener("focus", refreshWhenVisible);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [accessToken, headers, role, workspaceId]);

  async function enablePushNotifications() {
    if (pushActionInFlight.current) return;
    pushActionInFlight.current = true;
    pushStatusRevision.current += 1;
    setPushBusy(true);
    setError("");
    try {
      const endpoint = await enableWorkspacePushNotifications(
        headers,
        pushPublicKey,
        Boolean(pushEndpoint && !pushSubscriptionKnown),
      );
      await setWorkspacePushPreference(headers, true);
      setPushEnabled(true);
      setPushPermission(Notification.permission);
      setPushEndpoint(endpoint);
      setPushSubscriptionKnown(true);
      try {
        window.localStorage.setItem(`countadocs-push-opt-in:${role}:${workspaceId}`, "enabled");
      } catch (storageError: unknown) {
        console.warn("Could not save the workspace push preference:", storageError);
      }
    } catch (pushError: unknown) {
      setError(pushError instanceof Error ? pushError.message : "Could not enable push notifications.");
    } finally {
      pushActionInFlight.current = false;
      setPushBusy(false);
    }
  }

  async function disablePushNotifications() {
    if (pushActionInFlight.current) return;
    pushActionInFlight.current = true;
    const revision = ++pushStatusRevision.current;
    setPushBusy(true);
    setError("");
    try {
      const deviceDisabled = await disableWorkspacePushNotifications(headers, pushEndpoint);
      setPushEnabled(false);
      setPushEndpoint("");
      setPushSubscriptionKnown(false);
      try {
        window.localStorage.setItem(`countadocs-push-opt-in:${role}:${workspaceId}`, "disabled");
      } catch (storageError: unknown) {
        console.warn("Could not save the workspace push preference:", storageError);
      }
      if (!deviceDisabled) {
        setError("Push alerts were removed from this workspace, but this device could not unsubscribe. Try disabling again.");
      }
    } catch (pushError: unknown) {
      setError(pushError instanceof Error ? pushError.message : "Could not disable push notifications.");
      try {
        const status = await loadWorkspacePushStatus(headers);
        if (revision !== pushStatusRevision.current) return;
        setPushEnabled(status.enabled);
        setPushPermission(status.permission);
        setPushEndpoint(status.endpoint);
        setPushSubscriptionKnown(status.endpointKnown);
        setPushAvailable(status.pushAvailable);
        setPushPublicKey(status.vapidPublicKey);
        setPushStatusResolved(true);
      } catch (statusError: unknown) {
        console.error("Could not refresh Push alerts after a disable failure:", statusError);
      }
    } finally {
      pushActionInFlight.current = false;
      setPushBusy(false);
    }
  }

  async function sendPushTest() {
    if (pushTestBusy || !pushEndpoint) return;
    setPushTestBusy(true);
    setPushTestResult("");
    setError("");
    try {
      const response = await fetch("/api/team/push-subscriptions/test", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ endpoint: pushEndpoint }),
        signal: AbortSignal.timeout(15_000),
      });
      const result = await response.json() as {
        sent?: boolean;
        providerStatusCode?: number | null;
        error?: string;
      };
      if (!response.ok || !result.sent) {
        throw new Error(result.error || "Could not send a test push notification.");
      }
      setPushTestResult(
        `${t("Test push accepted by provider.")} (HTTP ${result.providerStatusCode ?? "—"})`,
      );
    } catch (testError: unknown) {
      setError(testError instanceof Error ? testError.message : "Could not send a test push notification.");
    } finally {
      setPushTestBusy(false);
    }
  }

  function saveCustomSound(file: File | undefined) {
    if (!file || !onCustomSoundChange) return;
    if (!file.type.startsWith("audio/") || file.size < 1 || file.size > 512 * 1024) {
      setError("Choose an audio file smaller than 512 KB.");
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => setError("Could not read the selected notification sound.");
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        setError("The selected notification sound could not be saved.");
        return;
      }
      try {
        window.localStorage.setItem("countadocs-workspace-custom-sound", reader.result);
        onCustomSoundChange(reader.result);
        setError("");
      } catch (storageError: unknown) {
        setError(storageError instanceof Error ? storageError.message : "Could not save the selected notification sound.");
      }
    };
    reader.readAsDataURL(file);
  }

  const browserPushSupported = typeof window !== "undefined"
    && "Notification" in window
    && "PushManager" in window
    && "serviceWorker" in navigator;
  const pushAlertsEnabled = pushEnabled && pushPermission === "granted" && Boolean(pushEndpoint);
  const pushSettingsContextMissing = !accessToken || !workspaceId;
  const pushControlDisabled = pushSettingsContextMissing
    || !pushStatusResolved
    || pushBusy
    || !browserPushSupported
    || (!pushAvailable && !pushAlertsEnabled)
    || pushPermission === "denied";

  return (
    <section
      aria-labelledby="workspace-notifications-heading"
      className={className}
      style={style}
    >
      <div className="card-heading">
        <div>
          <h2 id="workspace-notifications-heading">{t("Notifications")}</h2>
          <p>{t("Choose how you receive workspace updates.")}</p>
        </div>
      </div>
      <div className="settings-fields">
        <div className="team-settings-grid">
          <label className="team-setting-option team-setting-toggle">
            <span>
              <strong>{t("In-app sound")}</strong>
              <small>{t("Play a sound for activity while this site is open.")}</small>
            </span>
            <input
              aria-label={t("In-app sound")}
              checked={soundEnabled}
              onChange={(event) => {
                const enabled = event.target.checked;
                onSoundEnabledChange(enabled);
                try {
                  window.localStorage.setItem(getWorkspaceSoundPreferenceKey(role), String(enabled));
                  setError("");
                } catch (storageError: unknown) {
                  setError(storageError instanceof Error ? storageError.message : "Could not save the sound setting.");
                }
              }}
              type="checkbox"
            />
          </label>
          {onCustomSoundChange && (
            <div className="team-setting-option team-setting-sound">
              <span>
                <strong>{t("Custom sound")}</strong>
                <small>{t("Choose an audio file up to 512 KB. Browser playback rules apply.")}</small>
              </span>
              <div>
                <label className="secondary-button team-file-picker">
                  {t("Choose sound")}
                  <input
                    accept="audio/*"
                    onChange={(event) => {
                      saveCustomSound(event.target.files?.[0]);
                      event.currentTarget.value = "";
                    }}
                    type="file"
                  />
                </label>
                {customSound && (
                  <button
                    className="team-text-button"
                    onClick={() => {
                      try {
                        window.localStorage.removeItem("countadocs-workspace-custom-sound");
                        onCustomSoundChange("");
                        setError("");
                      } catch (storageError: unknown) {
                        setError(storageError instanceof Error ? storageError.message : "Could not remove the custom sound.");
                      }
                    }}
                    type="button"
                  >
                    {t("Use default sound")}
                  </button>
                )}
              </div>
            </div>
          )}
          <label
            aria-busy={pushBusy}
            className={`team-setting-option team-setting-toggle team-setting-push${pushControlDisabled ? " disabled" : ""}`}
          >
            <span>
              <strong>{t("Push alerts")}</strong>
              <small>{t("Receive reminders and overdue alerts on this device.")}</small>
              {pushPermission === "denied" && (
                <small>{t("Blocked in browser settings. Allow notifications to enable.")}</small>
              )}
            </span>
            <input
              aria-label={t("Push alerts")}
              checked={pushAlertsEnabled}
              disabled={pushControlDisabled}
              onChange={(event) => {
                if (event.target.checked) {
                  void enablePushNotifications();
                } else {
                  void disablePushNotifications();
                }
              }}
              role="switch"
              type="checkbox"
            />
          </label>
          {pushAlertsEnabled && (
            <div className="team-setting-option team-setting-toggle">
              <span>
                <strong>{t("Test push alerts")}</strong>
                <small>{t("Send one test notification to this device.")}</small>
              </span>
              <button
                className="secondary-button"
                disabled={pushBusy || pushTestBusy}
                onClick={() => void sendPushTest()}
                type="button"
              >
                {pushTestBusy ? t("Sending…") : t("Send test")}
              </button>
            </div>
          )}
          {pushTestResult && <p role="status">{pushTestResult}</p>}
          {error && <p className="team-error" role="alert">{t(error)}</p>}
        </div>
      </div>
    </section>
  );
}
