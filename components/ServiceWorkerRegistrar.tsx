"use client";

import { useEffect } from "react";

export default function ServiceWorkerRegistrar() {
  useEffect(() => {
    if (
      typeof window === "undefined"
      || !window.isSecureContext
      || !("serviceWorker" in navigator)
    ) {
      return;
    }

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
  }, []);

  return null;
}
