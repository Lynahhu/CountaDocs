"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";

type TypingPayload = {
  userId: string;
  name: string;
  isTyping: boolean;
  role?: "manager" | "accountant";
  clientId?: string | null;
};

export function useWorkspaceTypingIndicator({
  supabase,
  accessToken,
  workspaceId,
  currentUserId,
  currentUserName,
  currentRole,
  clientId,
  enabled = true,
}: {
  supabase: SupabaseClient | null;
  accessToken: string;
  workspaceId: string | null | undefined;
  currentUserId: string | null | undefined;
  currentUserName: string;
  currentRole: "manager" | "accountant";
  clientId?: string | null;
  enabled?: boolean;
}) {
  const [typingSenderName, setTypingSenderName] = useState<string | null>(null);
  const channelRef = useRef<RealtimeChannel | null>(null);
  const lastSentTrueAtRef = useRef(0);
  const idleTimerRef = useRef<number | null>(null);
  const receiveFallbackTimerRef = useRef<number | null>(null);
  const isCurrentlyTypingRef = useRef(false);

  const clearIdleTimer = useCallback(() => {
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
  }, []);

  const clearReceiveFallbackTimer = useCallback(() => {
    if (receiveFallbackTimerRef.current !== null) {
      window.clearTimeout(receiveFallbackTimerRef.current);
      receiveFallbackTimerRef.current = null;
    }
  }, []);

  const broadcastTyping = useCallback((isTyping: boolean) => {
    const channel = channelRef.current;
    if (!channel || !currentUserId) return;
    const payload: TypingPayload = {
      userId: currentUserId,
      name: currentUserName || (currentRole === "manager" ? "Manager" : "Accountant"),
      isTyping,
      role: currentRole,
      clientId: clientId ?? null,
    };
    void channel.send({
      type: "broadcast",
      event: "typing",
      payload,
    });
  }, [clientId, currentRole, currentUserId, currentUserName]);

  const stopTyping = useCallback(() => {
    clearIdleTimer();
    if (!isCurrentlyTypingRef.current) return;
    isCurrentlyTypingRef.current = false;
    lastSentTrueAtRef.current = 0;
    broadcastTyping(false);
  }, [broadcastTyping, clearIdleTimer]);

  const handleTypingChange = useCallback((value: string) => {
    if (!enabled || !currentUserId) return;
    if (!value.trim()) {
      stopTyping();
      return;
    }

    const now = Date.now();
    if (!isCurrentlyTypingRef.current || now - lastSentTrueAtRef.current >= 2000) {
      isCurrentlyTypingRef.current = true;
      lastSentTrueAtRef.current = now;
      broadcastTyping(true);
    }

    clearIdleTimer();
    idleTimerRef.current = window.setTimeout(() => {
      stopTyping();
    }, 3000);
  }, [broadcastTyping, clearIdleTimer, currentUserId, enabled, stopTyping]);

  useEffect(() => {
    if (!enabled || !supabase || !workspaceId || !currentUserId || !accessToken) {
      setTypingSenderName(null);
      return;
    }

    supabase.realtime.setAuth(accessToken);
    const channel = supabase
      .channel(`workspace-typing:${workspaceId}`)
      .on("broadcast", { event: "typing" }, ({ payload }) => {
        const data = payload as Partial<TypingPayload> | undefined;
        if (!data || typeof data.userId !== "string" || typeof data.isTyping !== "boolean") return;
        if (data.userId === currentUserId && (!data.role || data.role === currentRole)) return;
        if (clientId && data.clientId && data.clientId !== clientId) return;

        clearReceiveFallbackTimer();
        if (!data.isTyping) {
          setTypingSenderName(null);
          return;
        }

        const senderName = typeof data.name === "string" && data.name.trim()
          ? data.name.trim()
          : data.role === "manager" ? "Manager" : "Accountant";
        setTypingSenderName(senderName);
        receiveFallbackTimerRef.current = window.setTimeout(() => {
          setTypingSenderName(null);
        }, 4000);
      })
      .subscribe();

    channelRef.current = channel;

    return () => {
      clearIdleTimer();
      clearReceiveFallbackTimer();
      if (isCurrentlyTypingRef.current) {
        isCurrentlyTypingRef.current = false;
        void channel.send({
          type: "broadcast",
          event: "typing",
          payload: {
            userId: currentUserId,
            name: currentUserName,
            isTyping: false,
            role: currentRole,
            clientId: clientId ?? null,
          } satisfies TypingPayload,
        });
      }
      channelRef.current = null;
      setTypingSenderName(null);
      void supabase.removeChannel(channel);
    };
  }, [
    accessToken,
    clearIdleTimer,
    clearReceiveFallbackTimer,
    clientId,
    currentRole,
    currentUserId,
    currentUserName,
    enabled,
    supabase,
    workspaceId,
  ]);

  return {
    typingSenderName,
    handleTypingChange,
    stopTyping,
  };
}
