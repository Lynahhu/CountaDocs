"use client";

import { useEffect } from "react";
import { playWorkspaceReminderSound } from "@/components/useWorkspaceNotificationSounds";

export default function ServiceWorkerRegistrar() {
  useEffect(() => {
    if (
      typeof window === "undefined"
      || !window.isSecureContext
      || !("serviceWorker" in navigator)
    ) {
      return;
    }

    const onServiceWorkerMessage = (event: MessageEvent<unknown>) => {
      if (
        event.data === null
        || typeof event.data !== "object"
        || (event.data as { type?: unknown }).type !== "workspace-message-alert"
        || document.visibilityState !== "visible"
      ) {
        return;
      }

      const preferenceKey = window.location.pathname.startsWith("/accountant")
        ? "countadocs-accountant-workspace-sound-enabled"
        : "countadocs-workspace-sound-enabled";
      let soundEnabled = true;
      try {
        const preference = window.localStorage.getItem(preferenceKey);
        soundEnabled = preference === null || preference === "true";
      } catch (storageError: unknown) {
        console.warn("Could not read the workspace message sound setting:", storageError);
      }
      if (soundEnabled) {
        void playWorkspaceReminderSound().catch((audioError: unknown) => {
          console.warn("Could not play the workspace message alert sound:", audioError);
        });
      }
    };
    navigator.serviceWorker.addEventListener("message", onServiceWorkerMessage);

    navigator.serviceWorker
      .getRegistration("/")
      .then((existing) => existing ?? navigator.serviceWorker.register(
        "/sw.js",
        { scope: "/", updateViaCache: "none" },
      ))
      .then((registration) => {
        console.info("[ServiceWorker] registered:", registration.scope);
      })
      .catch((error: unknown) => {
        console.error("[ServiceWorker] registration failed:", error);
      });

    return () => {
      navigator.serviceWorker.removeEventListener("message", onServiceWorkerMessage);
    };
  }, []);

  return null;
}
