"use client";

import { useSyncExternalStore } from "react";

export type Locale = "en" | "fr" | "ar";

const storageKey = "countadocs-locale";
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function getSnapshot(): Locale {
  const savedLocale = window.localStorage.getItem(storageKey);
  return savedLocale === "fr" || savedLocale === "ar" ? savedLocale : "en";
}

function getServerSnapshot(): Locale {
  return "en";
}

export function useLocale() {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

export function saveLocalePreference(locale: Locale) {
  window.localStorage.setItem(storageKey, locale);
  listeners.forEach((listener) => listener());
}
