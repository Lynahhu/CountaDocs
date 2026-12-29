"use client";

import { useEffect, useRef } from "react";
import { isOverdueWorkspaceNotification } from "@/lib/workspace-notifications";

type WorkspaceSoundNotification = {
  id: string;
  title: string;
  message?: string;
  type?: string;
};

let workspaceAudio: HTMLAudioElement | null = null;

function getWorkspaceAudio() {
  if (!workspaceAudio) workspaceAudio = new Audio();
  return workspaceAudio;
}

export function primeWorkspaceNotificationSound() {
  const audio = getWorkspaceAudio();
  audio.src = "/sounds/notification.mp3";
  audio.muted = true;
  void audio.play().then(() => {
    audio.pause();
    audio.currentTime = 0;
    audio.muted = false;
  }).catch((audioError: unknown) => {
    audio.muted = false;
    console.warn("The browser blocked notification sound playback:", audioError);
  });
}

async function playWorkspaceAudio(source: string, soundLabel: string) {
  const audio = getWorkspaceAudio();
  audio.src = source;
  audio.currentTime = 0;
  let finishPlayback = () => {};
  let timeoutId: number | undefined;
  const playbackFinished = new Promise<void>((resolve) => {
    finishPlayback = () => {
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      audio.removeEventListener("ended", finishPlayback);
      audio.removeEventListener("error", finishPlayback);
      resolve();
    };
    audio.addEventListener("ended", finishPlayback);
    audio.addEventListener("error", finishPlayback);
    timeoutId = window.setTimeout(() => {
      audio.pause();
      finishPlayback();
    }, 15_000);
  });
  try {
    await audio.play();
    await playbackFinished;
  } catch (audioError: unknown) {
    finishPlayback();
    audio.pause();
    console.warn(`The browser blocked the ${soundLabel}:`, audioError);
  }
}

export function useWorkspaceNotificationSounds(
  notifications: readonly WorkspaceSoundNotification[],
  enabled: boolean,
  loading: boolean,
  customSound = "",
) {
  const seenNotificationIdsRef = useRef(new Set<string>());
  const notificationHistoryInitializedRef = useRef(false);
  const soundQueueRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    if (!enabled) return;
    const activateAudio = () => primeWorkspaceNotificationSound();
    window.addEventListener("pointerdown", activateAudio, { once: true });
    window.addEventListener("keydown", activateAudio, { once: true });
    return () => {
      window.removeEventListener("pointerdown", activateAudio);
      window.removeEventListener("keydown", activateAudio);
    };
  }, [enabled]);

  useEffect(() => {
    if (loading) {
      seenNotificationIdsRef.current.clear();
      notificationHistoryInitializedRef.current = false;
      return;
    }
    const incomingNotifications = notifications.filter((notification) => {
      if (seenNotificationIdsRef.current.has(notification.id)) return false;
      seenNotificationIdsRef.current.add(notification.id);
      return true;
    });
    if (!notificationHistoryInitializedRef.current) {
      notificationHistoryInitializedRef.current = true;
      return;
    }
    if (!enabled || incomingNotifications.length === 0) return;

    const hasOverdueNotification = incomingNotifications.some(isOverdueWorkspaceNotification);
    const source = hasOverdueNotification
      ? "/sounds/overdue.mp3"
      : customSound || "/sounds/notification.mp3";
    const soundLabel = hasOverdueNotification
      ? "overdue notification sound"
      : "workspace notification sound";
    soundQueueRef.current = soundQueueRef.current.then(
      () => playWorkspaceAudio(source, soundLabel),
    );
  }, [customSound, enabled, loading, notifications]);
}
