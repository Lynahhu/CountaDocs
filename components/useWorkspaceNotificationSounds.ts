"use client";

import { useEffect, useRef } from "react";
import { isOverdueWorkspaceNotification } from "@/lib/workspace-notifications";

type WorkspaceSoundNotification = {
  id: string;
  title: string;
  message?: string;
  type?: string;
};

async function playWorkspaceAudio(source: string, soundLabel: string) {
  const audio = new Audio(source);
  let finishPlayback = () => {};
  const playbackFinished = new Promise<void>((resolve) => {
    finishPlayback = () => {
      audio.removeEventListener("ended", finishPlayback);
      audio.removeEventListener("error", finishPlayback);
      resolve();
    };
    audio.addEventListener("ended", finishPlayback);
    audio.addEventListener("error", finishPlayback);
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
