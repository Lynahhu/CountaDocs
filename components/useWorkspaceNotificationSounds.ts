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
let workspaceAudioQueue: Promise<void> = Promise.resolve();

function getWorkspaceAudio() {
  if (!workspaceAudio) workspaceAudio = new Audio();
  return workspaceAudio;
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

function queueWorkspaceAudio(source: string, soundLabel: string) {
  workspaceAudioQueue = workspaceAudioQueue.then(
    () => playWorkspaceAudio(source, soundLabel),
  ).catch((audioError: unknown) => {
    console.warn(`Could not play the ${soundLabel}:`, audioError);
  });
  return workspaceAudioQueue;
}

export function playWorkspaceReminderSound() {
  return queueWorkspaceAudio("/sounds/reminder.mp3", "reminder notification sound");
}

export function useWorkspaceNotificationSounds(
  notifications: readonly WorkspaceSoundNotification[],
  enabled: boolean,
  loading: boolean,
  customSound = "",
) {
  const seenNotificationIdsRef = useRef(new Set<string>());
  const notificationHistoryInitializedRef = useRef(false);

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
    const source = hasOverdueNotification ? "/sounds/overdue.mp3" : customSound || "/sounds/reminder.mp3";
    const soundLabel = hasOverdueNotification
      ? "overdue notification sound"
      : "workspace notification sound";
    void queueWorkspaceAudio(source, soundLabel);
  }, [customSound, enabled, loading, notifications]);
}
