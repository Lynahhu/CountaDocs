"use client";

import QRCode from "qrcode";
import jsQR from "jsqr";
import Image from "next/image";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { FormEvent } from "react";
import AccountantDocumentsView, {
  type ConnectedAccountantDocument,
  type ConnectedAccountantRequest,
} from "@/components/AccountantDocumentsView";
import AccountantMessagesView, {
  type AccountantConversationMessage,
} from "@/components/AccountantMessagesView";
import AccountantSettingsView from "@/components/AccountantSettingsView";
import ManagerAccountantRequests from "@/components/ManagerAccountantRequests";
import { defaultDocumentTypes, parseDocumentTypeOptions } from "@/lib/document-types";
import type { DocumentTypeOption } from "@/lib/document-types";
import { useLocale } from "@/lib/locale";
import type { Locale } from "@/lib/locale";
import { translate } from "@/lib/translations";
import { isOverdueWorkspaceNotification } from "@/lib/workspace-notifications";
import {
  disableWorkspacePushNotifications,
  enableWorkspacePushNotifications,
  loadWorkspacePushStatus,
} from "@/lib/workspace-push-client";
import { getServerManagedAccessToken, getSupabaseClient, restoreServerManagedSession } from "@/lib/supabase";

type TeamRole = "manager" | "accountant";
type TeamMember = { userId: string; name: string; email?: string; role: TeamRole; joinedAt?: string };
type TeamMessage = {
  id: string;
  sender_id: string;
  sender_role: TeamRole;
  sender_name: string;
  content: string;
  created_at: string;
  read_by: string[];
  read_by_ids: string[];
  is_read?: boolean;
  pinned_at?: string | null;
  reply_to_message_id?: string | null;
  forwarded_from_message_id?: string | null;
};
type TeamInvitation = {
  id: string;
  invitee_email: string | null;
  access_code?: string | null;
  qr_code?: string | null;
  expires_at: string;
  max_uses: number;
  uses_count: number;
  revoked_at: string | null;
  created_at: string;
};
type TeamFile = {
  id: string;
  uploaded_by: string;
  storage_path?: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  created_at: string;
  signed_url?: string;
};
export type AccountantView = "messages" | "documents" | "settings";
export type TeamNotification = {
  id: string;
  sender_id: string;
  type: "message" | "nudge" | "reminder" | "update" | "file";
  title: string;
  message: string;
  related_message_id: string | null;
  related_file_id: string | null;
  target_url: string | null;
  is_read: boolean;
  created_at: string;
};
type NudgeRequestOption = {
  id: string;
  accountant_id: string;
  label: string;
  required_document_count: number;
  uploaded_count: number;
  deadline_at: string | null;
  status: "pending" | "submitted" | "cancelled";
  client: { name: string | null; company_name: string | null } | null;
};
const managerOnlyDocumentNotificationTitles = new Set([
  "Document submitted",
  "Document uploaded",
  "Request complete",
]);

function isManagerOnlyDocumentNotification(notification: TeamNotification) {
  return notification.type === "file" && managerOnlyDocumentNotificationTitles.has(notification.title);
}

function getWorkspaceNotificationsUrl(role: TeamRole) {
  return role === "accountant"
    ? "/api/team/notifications?view=accountant"
    : "/api/team/notifications";
}

export type AccountantWorkspaceChrome = {
  workspaceId: string;
  publicWorkspaceId: string;
  workspaceName: string;
  accessCode: string;
  qrCode: string;
  userProfile: { fullName: string; email: string; recoveryPhone: string };
  notifications: TeamNotification[];
  onMarkNotificationsRead: (id?: string) => Promise<void>;
};
type TeamData = {
  joined: boolean;
  role: TeamRole;
  currentUserId: string;
  userProfile?: { fullName: string; email: string; recoveryPhone: string };
  workspace?: {
    id: string;
    name: string;
    conversationId: string;
    publicWorkspaceId?: string;
    accessCode?: string;
    qrCode?: string;
  };
  members?: TeamMember[];
  messages?: TeamMessage[];
  files?: TeamFile[];
  invitations?: TeamInvitation[];
};
type AccountantWorkspaceSnapshot = {
  team: TeamData;
  notifications: TeamNotification[];
  files: TeamFile[];
  cachedAt: number;
};
const accountantWorkspaceSnapshots = new Map<string, AccountantWorkspaceSnapshot>();
const accountantWorkspaceSnapshotLifetime = 5 * 60 * 1000;

function getAccountantWorkspaceSnapshotKey(workspaceId: string | null | undefined, accountEmail: string | undefined) {
  const normalizedEmail = accountEmail?.trim().toLowerCase();
  return workspaceId && normalizedEmail ? `${normalizedEmail}:${workspaceId}` : null;
}

function getAccountantWorkspaceSnapshot(workspaceId: string | null | undefined, accountEmail: string | undefined) {
  const key = getAccountantWorkspaceSnapshotKey(workspaceId, accountEmail);
  if (!key) return null;
  const snapshot = accountantWorkspaceSnapshots.get(key);
  if (!snapshot) return null;
  if (Date.now() - snapshot.cachedAt > accountantWorkspaceSnapshotLifetime) {
    accountantWorkspaceSnapshots.delete(key);
    return null;
  }
  return snapshot;
}

export function clearAccountantWorkspaceCache() {
  accountantWorkspaceSnapshots.clear();
}
const allowedTypes = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "text/csv",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);
const maximumUploadSize = 25 * 1024 * 1024;
const maximumQrImageDimension = 1200;
const allowedQrImageTypes = new Set(["image/jpeg", "image/png"]);
const subscribeToDeviceChanges = () => () => {};
const getServerMobileQrSnapshot = () => false;

function decodeQr(source: CanvasImageSource, sourceWidth: number, sourceHeight: number) {
  const scale = Math.min(1, maximumQrImageDimension / Math.max(sourceWidth, sourceHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(sourceWidth * scale));
  canvas.height = Math.max(1, Math.round(sourceHeight * scale));
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Could not process the QR image.");
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  return jsQR(image.data, image.width, image.height, { inversionAttempts: "attemptBoth" })?.data ?? null;
}

function extractInvitationCode(value: string) {
  const text = value.trim();
  try {
    const url = new URL(text);
    const param = url.searchParams.get("invite")
      || url.searchParams.get("code")
      || url.searchParams.get("accessCode");
    if (param) return param;
  } catch {
    // A manually entered code is not a URL.
  }
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.accessCode === "string") return parsed.accessCode;
      if (typeof parsed.code === "string") return parsed.code;
    }
  } catch {
    // Not JSON.
  }
  return text;
}

function formatInvitationCode(value: string) {
  const compact = value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  return compact.length > 4 ? `${compact.slice(0, 4)}-${compact.slice(4)}` : compact;
}

function isCompleteInvitationCode(value: string) {
  return /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/i.test(value.replace(/[^A-Z0-9]/gi, ""));
}

function getInvitationCodeFromQr(value: string) {
  const code = extractInvitationCode(value);
  if (!isCompleteInvitationCode(code)) {
    throw new Error("This QR code does not contain a valid 8-character access code.");
  }
  return formatInvitationCode(code);
}

function isMobileOrTabletDevice() {
  if (typeof navigator === "undefined") return false;
  const isAppleTablet = navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  return /Android|iPhone|iPad|iPod|Mobile|Tablet/i.test(navigator.userAgent) || isAppleTablet;
}

function supportsQrCamera() {
  if (typeof navigator === "undefined" || !("mediaDevices" in navigator)) return false;
  return typeof navigator.mediaDevices.getUserMedia === "function";
}

function isActiveInvitation(invitation: TeamInvitation) {
  return !invitation.revoked_at
    && Date.parse(invitation.expires_at) > Date.now()
    && invitation.uses_count < invitation.max_uses;
}

function formatTime(value: string, locale: Locale) {
  const localeTag = locale === "fr" ? "fr-DZ" : locale === "ar" ? "ar-DZ" : "en-DZ";
  return new Intl.DateTimeFormat(localeTag, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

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

function formatFileSize(size: number) {
  return size < 1024 * 1024
    ? `${Math.max(1, Math.round(size / 1024))} KB`
    : `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function isWorkspaceRequestTimeout(error: unknown) {
  if (error instanceof DOMException && error.name === "TimeoutError") return true;
  return error instanceof Error && /timed out|timeout/i.test(error.message);
}

export default function WorkspaceTeam({
  role,
  accessToken: initialAccessToken,
  workspaceId,
  joinOnly = false,
  joiningAdditionalWorkspace = false,
  onWorkspaceJoined,
  accountEmail,
  onSwitchAccount,
  onSignOut,
  onJoinAnotherWorkspace,
  signingOut = false,
  focusMessageId,
  focusFileId,
  accountantView: controlledAccountantView,
  onAccountantViewChange,
  onWorkspaceChromeChange,
}: {
  role: TeamRole;
  accessToken?: string;
  workspaceId?: string | null;
  joinOnly?: boolean;
  joiningAdditionalWorkspace?: boolean;
  onWorkspaceJoined?: (managerId: string) => void | Promise<void>;
  accountEmail?: string;
  onSwitchAccount?: () => void;
  onSignOut?: () => void;
  onJoinAnotherWorkspace?: () => void;
  signingOut?: boolean;
  focusMessageId?: string | null;
  focusFileId?: string | null;
  accountantView?: AccountantView;
  onAccountantViewChange?: (view: AccountantView) => void;
  onWorkspaceChromeChange?: (chrome: AccountantWorkspaceChrome) => void;
}) {
  const locale = useLocale();
  const t = useCallback((text: string) => translate(locale, text), [locale]);
  const initialWorkspaceSnapshot = role === "accountant" && initialAccessToken
    ? getAccountantWorkspaceSnapshot(workspaceId, accountEmail)
    : null;
  const [accessToken, setAccessToken] = useState(initialAccessToken ?? "");
  const [team, setTeam] = useState<TeamData | null>(initialWorkspaceSnapshot?.team ?? null);
  const [notifications, setNotifications] = useState<TeamNotification[]>(
    (initialWorkspaceSnapshot?.notifications ?? []).filter((notification) =>
      role !== "accountant" || !isManagerOnlyDocumentNotification(notification)
    ),
  );
  const [files, setFiles] = useState<TeamFile[]>(initialWorkspaceSnapshot?.files ?? []);
  const [accountantDocuments, setAccountantDocuments] = useState<ConnectedAccountantDocument[]>([]);
  const [accountantRequests, setAccountantRequests] = useState<ConnectedAccountantRequest[]>([]);
  const [accountantRequestSyncMessage, setAccountantRequestSyncMessage] = useState("");
  const [accountantRequestWorkspaceOptions, setAccountantRequestWorkspaceOptions] = useState<Array<{ id: string; name: string }>>([]);
  const [accountantDocumentTypes, setAccountantDocumentTypes] = useState<DocumentTypeOption[]>(defaultDocumentTypes);
  const [accountantDocumentsLoading, setAccountantDocumentsLoading] = useState(false);
  const [accountantProfile, setAccountantProfile] = useState<{ fullName: string; email: string; recoveryPhone: string }>({
    fullName: accountEmail?.split("@")[0] || "Accountant",
    email: accountEmail ?? "",
    recoveryPhone: "",
  });
  const [loading, setLoading] = useState(!joinOnly && !initialWorkspaceSnapshot);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const [invitationCode, setInvitationCode] = useState("");
  const [invitationQr, setInvitationQr] = useState("");
  const [invitationEmail, setInvitationEmail] = useState("");
  const [connectAccountantEmail, setConnectAccountantEmail] = useState("");
  const [connectAccountantCode, setConnectAccountantCode] = useState("");
  const [connectAccountantNotice, setConnectAccountantNotice] = useState("");
  const [requestsRefreshSignal, setRequestsRefreshSignal] = useState(0);
  const [accountantSelfAccess, setAccountantSelfAccess] = useState<{
    accessCode: string;
    qrCode: string;
    publicWorkspaceId: string;
  } | null>(null);
  const [copiedSelfAccessCode, setCopiedSelfAccessCode] = useState(false);
  const [joinCode, setJoinCode] = useState(() => (
    typeof window === "undefined" ? "" : formatInvitationCode(new URLSearchParams(window.location.search).get("invite") ?? "")
  ));
  const [joinNotice, setJoinNotice] = useState("");
  const [messageDraft, setMessageDraft] = useState("");
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editedMessageIds, setEditedMessageIds] = useState<Set<string>>(() => new Set());
  const [nudgeDraft, setNudgeDraft] = useState("");
  const [nudgeNotice, setNudgeNotice] = useState("");
  const [nudgeRequestId, setNudgeRequestId] = useState("");
  const [nudgeRequestOptions, setNudgeRequestOptions] = useState<NudgeRequestOption[]>([]);
  const [notificationType, setNotificationType] = useState<"nudge" | "reminder" | "update">("nudge");
  const [notificationRecipientId, setNotificationRecipientId] = useState("");
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [cameraActive, setCameraActive] = useState(false);
  const showMobileQrOptions = useSyncExternalStore(
    subscribeToDeviceChanges,
    isMobileOrTabletDevice,
    getServerMobileQrSnapshot,
  );
  const [joinMethod, setJoinMethod] = useState<"scan" | "code">("code");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [internalAccountantView, setInternalAccountantView] = useState<AccountantView>("messages");
  const accountantView = controlledAccountantView ?? internalAccountantView;
  const showAccountantNavigation = role === "accountant" && controlledAccountantView === undefined;
  function setAccountantView(view: AccountantView) {
    setInternalAccountantView(view);
    onAccountantViewChange?.(view);
  }
  const [soundEnabled, setSoundEnabled] = useState(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.localStorage.getItem("countadocs-workspace-sound-enabled") === "true";
    } catch (storageError: unknown) {
      console.warn("Could not load the workspace notification sound setting:", storageError);
      return false;
    }
  });
  const [customSound, setCustomSound] = useState(() => {
    if (typeof window === "undefined") return "";
    try {
      return window.localStorage.getItem("countadocs-workspace-custom-sound") ?? "";
    } catch (storageError: unknown) {
      console.warn("Could not load the custom workspace notification sound:", storageError);
      return "";
    }
  });
  const [pushAvailable, setPushAvailable] = useState(false);
  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushPermission, setPushPermission] = useState<NotificationPermission | "unsupported">("default");
  const [pushPublicKey, setPushPublicKey] = useState("");
  const [pushEndpoint, setPushEndpoint] = useState("");
  const [pushBusy, setPushBusy] = useState(false);
  const [pushError, setPushError] = useState("");
  const settingsVisible = role === "manager" ? settingsOpen : accountantView === "settings";
  const seenNotificationIdsRef = useRef(new Set<string>());
  const notificationHistoryInitializedRef = useRef(false);
  const notificationSoundQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingMessagesRef = useRef(new Map<string, TeamMessage>());
  const recentlySavedMessagesRef = useRef(new Map<string, TeamMessage>());
  const loadSeqRef = useRef(0);
  const activeLoadRef = useRef<{ key: string; requestSeq: number } | null>(null);
  const [sendingMessage, setSendingMessage] = useState(false);
  const [pinReplacementMessageId, setPinReplacementMessageId] = useState<string | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const messageComposerRef = useRef<HTMLTextAreaElement>(null);
  const nudgeRequestOptionsLoadingRef = useRef(false);
  const workspaceHeaders = useMemo(() => {
    const headers: Record<string, string> = {};
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    if (workspaceId) headers["x-workspace-id"] = workspaceId;
    headers["x-workspace-role"] = role;
    return headers;
  }, [accessToken, role, workspaceId]);

  useEffect(() => {
    if (initialAccessToken) {
      queueMicrotask(() => setAccessToken(initialAccessToken));
      return;
    }
    let active = true;
    const supabase = getSupabaseClient();
    if (!supabase) {
      void Promise.resolve().then(() => {
        if (!active) return;
        setError("Supabase is not configured.");
        setLoading(false);
      });
      return () => {
        active = false;
      };
    }
    void getServerManagedAccessToken(supabase).then((token) => {
      if (!active) return;
      if (!token) {
        setError("Sign in again to access the workspace team.");
        setLoading(false);
        return;
      }
      setAccessToken(token);
    }).catch((tokenError: unknown) => {
      if (active) {
        setError(tokenError instanceof Error ? tokenError.message : "Could not restore your sign-in session.");
        setLoading(false);
      }
    });
    return () => {
      active = false;
    };
  }, [initialAccessToken]);

  const loadData = useCallback(async (showLoading = false) => {
    if (joinOnly || !accessToken) return;
    const loadKey = `${role}:${workspaceId ?? ""}`;
    const activeLoad = activeLoadRef.current;
    if (activeLoad?.key === loadKey) return;
    const requestSeq = ++loadSeqRef.current;
    const loadRequest = { key: loadKey, requestSeq };
    activeLoadRef.current = loadRequest;
    if (showLoading) setLoading(true);
    try {
      let activeHeaders = workspaceHeaders;
      const fetchWithSessionRetry = async (url: string, init: RequestInit) => {
        const request = (baseHeaders: Record<string, string>) => {
          const headers = new Headers(baseHeaders);
          new Headers(init.headers).forEach((value, key) => headers.set(key, value));
          return fetch(url, { ...init, headers });
        };
        const response = await request(activeHeaders);
        if (response.status !== 401) return response;

        const supabase = getSupabaseClient();
        if (!supabase) return response;
        const restored = await restoreServerManagedSession(supabase);
        if (!restored.authenticated) return response;

        const freshToken = await getServerManagedAccessToken(supabase);
        if (!freshToken) return response;
        setAccessToken(freshToken);
        activeHeaders = {
          ...activeHeaders,
          Authorization: `Bearer ${freshToken}`,
        };
        return request(activeHeaders);
      };
      const fetchWithTimeoutRetry = async (url: string, init: RequestInit) => {
        let attempt = 0;
        while (true) {
          try {
            return await fetchWithSessionRetry(url, init);
          } catch (requestError: unknown) {
            if (!isWorkspaceRequestTimeout(requestError) || attempt >= 1) throw requestError;
            attempt += 1;
            if (requestSeq !== loadSeqRef.current) throw requestError;
          }
        }
      };

      const teamResponse = await fetchWithTimeoutRetry("/api/team", {
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
      const teamResult = await teamResponse.json() as { data?: TeamData; error?: string };
      if (!teamResponse.ok || !teamResult.data) {
        throw new Error(teamResult.error || "Could not load the workspace.");
      }
      if (requestSeq !== loadSeqRef.current) return;

      const loadedTeam = teamResult.data;
      const extras = new Map<string, TeamMessage>();
      for (const message of pendingMessagesRef.current.values()) extras.set(message.id, message);
      for (const message of recentlySavedMessagesRef.current.values()) extras.set(message.id, message);
      for (const message of loadedTeam.messages ?? []) extras.delete(message.id);
      const messages = [...(loadedTeam.messages ?? [])];
      for (const message of extras.values()) messages.push(message);
      messages.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
      const mergedTeam = { ...loadedTeam, messages };
      setTeam(mergedTeam);
      if (loadedTeam.userProfile) {
        setAccountantProfile(loadedTeam.userProfile);
      }
      setError("");
      if (role === "accountant") setLoading(false);
      if (!loadedTeam.joined) {
        setNotifications([]);
        setFiles([]);
        const snapshotKey = getAccountantWorkspaceSnapshotKey(workspaceId, loadedTeam.userProfile?.email);
        if (role === "accountant" && snapshotKey) accountantWorkspaceSnapshots.delete(snapshotKey);
        return;
      }
      if (role === "accountant") {
        const snapshotKey = getAccountantWorkspaceSnapshotKey(workspaceId, loadedTeam.userProfile?.email);
        if (snapshotKey) {
          const previousSnapshot = getAccountantWorkspaceSnapshot(workspaceId, loadedTeam.userProfile?.email);
          accountantWorkspaceSnapshots.set(snapshotKey, {
            team: mergedTeam,
            notifications: (previousSnapshot?.notifications ?? []).filter((notification) =>
              !isManagerOnlyDocumentNotification(notification)
            ),
            files: [],
            cachedAt: Date.now(),
          });
        }
      }

      const [notificationResponse, fileResponse] = await Promise.all([
        fetchWithTimeoutRetry(getWorkspaceNotificationsUrl(role), {
          cache: "no-store",
          signal: AbortSignal.timeout(15_000),
        }),
        role === "manager"
          ? fetchWithTimeoutRetry("/api/team/files", { cache: "no-store", signal: AbortSignal.timeout(15_000) })
          : Promise.resolve(null),
      ]);
      const notificationResult = await notificationResponse.json() as { data?: TeamNotification[]; error?: string };
      const fileResult = fileResponse
        ? await fileResponse.json() as { data?: TeamFile[]; error?: string }
        : null;
      if (!notificationResponse.ok || !notificationResult.data) {
        throw new Error(notificationResult.error || "Could not load workspace notifications.");
      }
      if (role === "manager" && (!fileResponse?.ok || !fileResult?.data)) {
        throw new Error(fileResult?.error || "Could not load shared workspace files.");
      }
      const unreadMessageNotifications = notificationResult.data.some((notification) =>
        notification.type === "message" && !notification.is_read
      );
      if (unreadMessageNotifications) {
        const readResponse = await fetchWithTimeoutRetry(getWorkspaceNotificationsUrl(role), {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "message" }),
        });
        const readResult = await readResponse.json() as { error?: string };
        if (!readResponse.ok) throw new Error(readResult.error || "Could not mark message notifications as read.");
      }
      const nextNotifications = notificationResult.data
        .filter((notification) => role !== "accountant" || !isManagerOnlyDocumentNotification(notification))
        .map((notification) =>
          notification.type === "message" ? { ...notification, is_read: true } : notification
        );
      const nextFiles = role === "manager" ? fileResult?.data ?? [] : [];
      setNotifications(nextNotifications);
      setFiles(nextFiles);

      const canMarkMessagesRead = role === "manager" || accountantView === "messages";
      const unseenMessages = canMarkMessagesRead && (loadedTeam.messages ?? []).some((message) =>
        (message.sender_id !== loadedTeam.currentUserId || message.sender_role !== role)
        && !message.read_by_ids.includes(loadedTeam.currentUserId)
      );
      let snapshotTeam = mergedTeam;
      if (unseenMessages) {
        setTeam((current) => current && current.joined
          ? {
            ...current,
            messages: (current.messages ?? []).map((message) =>
              message.sender_id !== current.currentUserId || message.sender_role !== role
                ? { ...message, is_read: true }
                : message),
          }
          : current);
        const readResponse = await fetchWithTimeoutRetry("/api/team/messages", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        const readResult = await readResponse.json() as { error?: string };
        if (!readResponse.ok) throw new Error(readResult.error || "Could not mark team messages as read.");
        snapshotTeam = {
          ...mergedTeam,
          messages: (mergedTeam.messages ?? []).map((message) =>
            message.sender_id !== mergedTeam.currentUserId || message.sender_role !== role
              ? {
                ...message,
                read_by_ids: Array.from(new Set([...message.read_by_ids, mergedTeam.currentUserId])),
                is_read: true,
              }
              : message),
        };
        setTeam((current) => current && current.joined
          ? {
            ...current,
            messages: (current.messages ?? []).map((message) =>
              message.sender_id !== current.currentUserId || message.sender_role !== role
                ? {
                  ...message,
                  read_by_ids: Array.from(new Set([...message.read_by_ids, current.currentUserId])),
                  is_read: true,
                }
                : message),
          }
          : current);
      }
      if (role === "accountant") {
        const snapshotKey = getAccountantWorkspaceSnapshotKey(workspaceId, loadedTeam.userProfile?.email);
        if (snapshotKey) {
          accountantWorkspaceSnapshots.set(snapshotKey, {
            team: snapshotTeam,
            notifications: nextNotifications,
            files: nextFiles,
            cachedAt: Date.now(),
          });
        }
      }
    } catch (loadError: unknown) {
      if (requestSeq === loadSeqRef.current) {
        setError(isWorkspaceRequestTimeout(loadError)
          ? "Workspace connection timed out. Check your connection and try again."
          : loadError instanceof Error ? loadError.message : "Could not load the workspace.");
      }
    } finally {
      if (activeLoadRef.current === loadRequest) {
        activeLoadRef.current = null;
        setLoading(false);
      }
    }
  }, [accessToken, accountantView, joinOnly, role, setAccessToken, setTeam, workspaceHeaders, workspaceId]);

  const fetchConnectedAccountantRequests = useCallback(async () => {
    const response = await fetch("/api/accountant/requests", {
      cache: "no-store",
      headers: workspaceHeaders,
    });
    const result = await response.json() as {
      data?: {
        accountantRequests?: ConnectedAccountantRequest[];
        accountantDocuments?: ConnectedAccountantDocument[];
        requestSync?: {
          identityVerified: boolean;
          managerWorkspaceLinked: boolean;
          matchingClientCount: number;
          configuredRequestCount: number;
          matchingManagerWorkspaces: Array<{ id: string; name: string }>;
        };
        userProfile?: { fullName: string; email: string; recoveryPhone: string };
      };
      error?: string;
    };
    if (!response.ok || !result.data) {
      throw new Error(result.error || "Could not load your connected requests and documents.");
    }
    return result.data;
  }, [workspaceHeaders]);

  const fetchWorkspaceDocumentTypes = useCallback(async () => {
    const response = await fetch("/api/workspace/document-types", {
      cache: "no-store",
      headers: workspaceHeaders,
    });
    const result = await response.json() as { data?: unknown; error?: string };
    if (!response.ok || !Array.isArray(result.data)) {
      throw new Error(result.error || "Could not load the workspace document types.");
    }
    const types = parseDocumentTypeOptions(result.data);
    if (!types) throw new Error("The workspace document type list is invalid.");
    return types;
  }, [workspaceHeaders]);

  const reloadAccountantDocuments = useCallback(async () => {
    const [requestData, types] = await Promise.all([
      fetchConnectedAccountantRequests(),
      fetchWorkspaceDocumentTypes(),
    ]);
    const requestSync = requestData.requestSync;
    const matchingWorkspaces = requestSync?.matchingManagerWorkspaces ?? [];
    const hasActiveRequests = (requestData.accountantRequests ?? [])
      .some((request) => request.status !== "cancelled");
    if (
      !hasActiveRequests
      && requestSync?.matchingClientCount === 0
      && matchingWorkspaces.length === 1
      && new URL(window.location.href).searchParams.get("workspaceId") !== matchingWorkspaces[0].id
    ) {
      const targetUrl = new URL(window.location.href);
      targetUrl.searchParams.set("workspaceId", matchingWorkspaces[0].id);
      targetUrl.searchParams.set("view", "documents");
      window.location.replace(targetUrl.toString());
      return;
    }

    setAccountantDocuments(requestData.accountantDocuments ?? []);
    setAccountantRequests(requestData.accountantRequests ?? []);
    setAccountantRequestWorkspaceOptions(matchingWorkspaces);
    setAccountantRequestSyncMessage(hasActiveRequests || !requestSync
      ? ""
      : !requestSync.identityVerified
        ? "Verify your Accountant email before matching Manager client requests."
        : !requestSync.managerWorkspaceLinked
          ? "This Accountant account is not linked to the selected Manager workspace."
          : matchingWorkspaces.length > 1
            ? "Your sign-in email matches clients in multiple Manager workspaces. Choose where the Manager added this request."
          : requestSync.matchingClientCount === 0
            ? "No Manager client record with this sign-in email was found in the selected workspace. Check the email and workspace."
            : requestSync.configuredRequestCount === 0
              ? "A client record matches this email, but it does not have a valid document type set."
              : "A matching client was found, but no active request is available. Check whether the request was cancelled.");
    if (requestData.userProfile) setAccountantProfile(requestData.userProfile);
    setAccountantDocumentTypes(types);
  }, [fetchConnectedAccountantRequests, fetchWorkspaceDocumentTypes]);

  useEffect(() => {
    if (role !== "accountant" || accountantView !== "documents" || !accessToken || joinOnly) return;
    let active = true;
    queueMicrotask(() => {
      void reloadAccountantDocuments()
        .then(() => {
          if (active) setError("");
        })
        .catch((loadError: unknown) => {
          if (active) setError(loadError instanceof Error ? loadError.message : "Could not load your documents.");
        })
        .finally(() => {
          if (active) setAccountantDocumentsLoading(false);
        });
    });
    return () => {
      active = false;
    };
  }, [accessToken, accountantView, joinOnly, reloadAccountantDocuments, role]);

  useEffect(() => {
    if (role !== "accountant" || accountantView !== "documents" || !accessToken || joinOnly) return;
    const interval = window.setInterval(() => {
      void reloadAccountantDocuments().catch(() => {});
    }, 5000);
    return () => window.clearInterval(interval);
  }, [accessToken, accountantView, joinOnly, reloadAccountantDocuments, role]);

  useEffect(() => {
    let active = true;
    const loadInitialData = async () => {
      if (joinOnly) {
        await Promise.resolve();
        if (!active) return;
        setTeam({ joined: false, role: "accountant", currentUserId: "" });
        setLoading(false);
        return;
      }
      await loadData();
    };
    void loadInitialData();
    return () => {
      active = false;
    };
  }, [joinOnly, loadData]);

  useEffect(() => {
    if (!loading || joinOnly) return;
    const timeoutId = window.setTimeout(() => {
      if (!accessToken) {
        setLoading(false);
        setError((current) => current || "Workspace sign-in took too long. Reload or sign in again.");
      }
    }, 20_000);
    return () => window.clearTimeout(timeoutId);
  }, [accessToken, joinOnly, loading]);

  useEffect(() => {
    if (joinOnly || !team?.joined) return;
    const refreshOnReturn = () => {
      if (document.visibilityState === "visible") void loadData();
    };
    const interval = window.setInterval(() => {
      void loadData();
    }, 2000);
    window.addEventListener("focus", refreshOnReturn);
    document.addEventListener("visibilitychange", refreshOnReturn);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refreshOnReturn);
      document.removeEventListener("visibilitychange", refreshOnReturn);
    };
  }, [joinOnly, loadData, team?.joined]);

  useEffect(() => {
    if (!team?.joined || !accessToken || joinOnly) return;
    if (role === "accountant" && accountantView !== "messages") return;
    let active = true;
    const markActiveChatRead = async () => {
      try {
        const response = await fetch("/api/team/messages", {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            ...workspaceHeaders,
          },
          body: JSON.stringify({}),
        });
        if (active && response.ok) void loadData();
      } catch {
        // The polling/realtime refresh will retry read-state synchronization.
      }
    };
    void markActiveChatRead();
    return () => {
      active = false;
    };
  }, [accessToken, accountantView, joinOnly, loadData, role, team?.joined, workspaceHeaders]);

  useEffect(() => {
    if (!team?.joined) return;
    const targetId = focusMessageId
      ? `team-message-${focusMessageId}`
      : focusFileId
        ? role === "accountant"
          ? `accountant-document-${focusFileId}`
          : `team-file-${focusFileId}`
        : null;
    if (!targetId) return;
    const animationFrame = window.requestAnimationFrame(() => {
      document.getElementById(targetId)?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => window.cancelAnimationFrame(animationFrame);
  }, [team?.joined, team?.messages, files, accountantDocuments, focusMessageId, focusFileId, role]);

  useEffect(() => {
    const workspaceId = team?.workspace?.id;
    if (!team?.joined || !workspaceId) return;
    const supabase = getSupabaseClient();
    if (!supabase) return;
    supabase.realtime.setAuth(accessToken);
    let channel = supabase
      .channel(`workspace-team:${workspaceId}:${team.currentUserId}:${role}`)
      .on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "workspace_messages",
        filter: `manager_id=eq.${workspaceId}`,
      }, () => void loadData())
      .on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "workspace_message_reads",
      }, () => void loadData())
      .on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "workspace_notifications",
        filter: `recipient_id=eq.${team.currentUserId}`,
      }, () => void loadData());
    if (role === "manager") {
      channel = channel.on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "workspace_files",
        filter: `manager_id=eq.${workspaceId}`,
      }, () => void loadData());
    } else {
      channel = channel
        .on("postgres_changes", {
          event: "*",
          schema: "public",
          table: "clients",
          filter: `manager_id=eq.${workspaceId}`,
        }, () => void reloadAccountantDocuments())
        .on("postgres_changes", {
          event: "*",
          schema: "public",
          table: "accountant_document_requests",
          filter: `accountant_id=eq.${team.currentUserId}`,
        }, () => void reloadAccountantDocuments())
        .on("postgres_changes", {
          event: "*",
          schema: "public",
          table: "workspace_document_types",
          filter: `manager_id=eq.${workspaceId}`,
        }, () => void reloadAccountantDocuments())
        .on("postgres_changes", {
          event: "*",
          schema: "public",
          table: "client_messages",
        }, () => void loadData())
        .on("postgres_changes", {
          event: "*",
          schema: "public",
          table: "client_documents",
        }, () => void reloadAccountantDocuments())
        .on("postgres_changes", {
          event: "*",
          schema: "public",
          table: "accountant_private_documents",
          filter: `accountant_id=eq.${team.currentUserId}`,
        }, () => void reloadAccountantDocuments());
    }
    channel = channel.on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "workspace_members",
        filter: `manager_id=eq.${workspaceId}`,
      }, () => void loadData());
    channel = channel.subscribe();

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [accessToken, loadData, reloadAccountantDocuments, role, team?.currentUserId, team?.joined, team?.workspace?.id]);

  useEffect(() => () => {
    cameraStreamRef.current?.getTracks().forEach((track) => track.stop());
  }, []);

  useEffect(() => {
    if (loading) return;
    const incomingNotifications: TeamNotification[] = [];
    for (const notification of notifications) {
      if (!seenNotificationIdsRef.current.has(notification.id)) {
        seenNotificationIdsRef.current.add(notification.id);
        if (notificationHistoryInitializedRef.current) incomingNotifications.push(notification);
      }
    }
    if (!notificationHistoryInitializedRef.current) {
      notificationHistoryInitializedRef.current = true;
      return;
    }
    if (!soundEnabled || incomingNotifications.length === 0) return;

    const hasOverdueNotification = incomingNotifications.some(isOverdueWorkspaceNotification);
    const source = hasOverdueNotification
      ? "/sounds/overdue.mp3"
      : customSound || "/sounds/notification.mp3";
    const soundLabel = hasOverdueNotification
      ? "overdue notification sound"
      : "workspace notification sound";
    notificationSoundQueueRef.current = notificationSoundQueueRef.current.then(
      () => playWorkspaceAudio(source, soundLabel),
    );
  }, [customSound, loading, notifications, soundEnabled]);

  useEffect(() => {
    if (!settingsVisible || !team?.joined || !team.workspace?.id || !accessToken) return;
    let active = true;
    const refreshPushStatus = async () => {
      try {
        const status = await loadWorkspacePushStatus(workspaceHeaders);
        if (!active) return;
        setPushEnabled(status.enabled);
        setPushAvailable(status.pushAvailable);
        setPushPermission(status.permission);
        setPushPublicKey(status.vapidPublicKey);
        setPushEndpoint(status.endpoint);
        setPushError("");
      } catch (settingsError: unknown) {
        if (active) {
          setPushError(settingsError instanceof Error ? settingsError.message : "Could not load push notification settings.");
        }
      }
    };
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") void refreshPushStatus();
    };
    void refreshPushStatus();
    window.addEventListener("focus", refreshWhenVisible);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      active = false;
      window.removeEventListener("focus", refreshWhenVisible);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [accessToken, settingsVisible, t, team?.joined, team?.workspace?.id, workspaceHeaders]);

  async function createInvitation() {
    setWorking(true);
    setError("");
    try {
      const response = await fetch("/api/team/invitations", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...workspaceHeaders },
        body: JSON.stringify({ email: invitationEmail }),
      });
      const result = await response.json() as { code?: string; qrCode?: string; invitationUrl?: string; error?: string };
      if (!response.ok || !result.code || !result.invitationUrl) {
        throw new Error(result.error || "Could not create an invitation.");
      }
      const qr = result.qrCode || await QRCode.toDataURL(result.invitationUrl, {
        errorCorrectionLevel: "M",
        margin: 2,
        width: 240,
        color: { dark: "#163826", light: "#FFFFFF" },
      });
      setInvitationCode(result.code);
      setInvitationQr(qr);
      await loadData();
    } catch (actionError: unknown) {
      setError(actionError instanceof Error ? actionError.message : "Could not create an invitation.");
    } finally {
      setWorking(false);
    }
  }

  async function revokeInvitation(id: string) {
    setWorking(true);
    setError("");
    try {
      const response = await fetch("/api/team/invitations", {
        method: "DELETE",
        headers: { "Content-Type": "application/json", ...workspaceHeaders },
        body: JSON.stringify({ id }),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error || "Could not revoke the invitation.");
      await loadData();
    } catch (actionError: unknown) {
      setError(actionError instanceof Error ? actionError.message : "Could not revoke the invitation.");
    } finally {
      setWorking(false);
    }
  }

  async function connectAccountantByCode() {
    if (working) return;
    const email = connectAccountantEmail.trim();
    const accessCode = formatInvitationCode(extractInvitationCode(connectAccountantCode));
    if (!isCompleteInvitationCode(accessCode)) {
      setError("Enter or scan the Accountant’s 8-character connection code.");
      return;
    }

    setWorking(true);
    setError("");
    setConnectAccountantNotice("");
    try {
      const response = await fetch("/api/team/accountants/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...workspaceHeaders },
        body: JSON.stringify(email ? { email, accessCode } : { accessCode }),
      });
      const result = await response.json() as {
        data?: { name?: string; email?: string; alreadyConnected?: boolean };
        error?: string;
      };
      if (!response.ok || !result.data) {
        throw new Error(result.error || "Could not connect this Accountant.");
      }
      const label = result.data.email
        ? `${result.data.name || "Accountant"} (${result.data.email})`
        : (result.data.name || "Accountant");
      setConnectAccountantNotice(
        result.data.alreadyConnected
          ? `${label} is already connected.`
          : `${label} connected successfully.`,
      );
      setConnectAccountantCode("");
      setConnectAccountantEmail("");
      setRequestsRefreshSignal((signal) => signal + 1);
      await loadData();
    } catch (actionError: unknown) {
      setError(actionError instanceof Error ? actionError.message : "Could not connect this Accountant.");
    } finally {
      setWorking(false);
    }
  }

  const joinWorkspace = useCallback(async (codeValue = joinCode) => {
    const code = formatInvitationCode(extractInvitationCode(codeValue));
    if (!isCompleteInvitationCode(code)) {
      setError("Enter the 8-character Manager code in XXXX-XXXX format.");
      return;
    }
    setWorking(true);
    setError("");
    setJoinNotice("");
    try {
      const supabase = getSupabaseClient();
      let token: string | null = accessToken ?? null;
      if (!token) {
        token = supabase ? await getServerManagedAccessToken(supabase) : null;
        if (!token) throw new Error("Sign in again to access the workspace team.");
        setAccessToken(token);
      }

      const submitJoin = (accessTokenValue: string) => fetch("/api/team/join", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...workspaceHeaders,
          Authorization: `Bearer ${accessTokenValue}`,
        },
        body: JSON.stringify({ code }),
      });

      let response = await submitJoin(token);
      if (response.status === 401 && supabase) {
        const restored = await restoreServerManagedSession(supabase);
        if (!restored.authenticated) {
          throw new Error("Your sign-in session expired. Sign in again, then re-enter the manager code.");
        }
        const { data, error: sessionError } = await supabase.auth.getSession();
        if (sessionError) throw sessionError;
        token = data.session?.access_token ?? "";
        if (!token) throw new Error("Your sign-in session expired. Sign in again, then re-enter the manager code.");
        setAccessToken(token);
        response = await submitJoin(token);
      }

      const result = await response.json() as { data?: { managerId?: string }; error?: string };
      if (!response.ok) throw new Error(result.error || "Could not join this workspace.");
      setJoinNotice("You joined the manager's workspace.");
      if (result.data?.managerId) {
        if (onWorkspaceJoined) {
          await onWorkspaceJoined(result.data.managerId);
        } else {
          await loadData(true);
        }
        return;
      }
      await loadData(true);
    } catch (actionError: unknown) {
      setError(actionError instanceof Error ? actionError.message : "Could not join this workspace.");
    } finally {
      setWorking(false);
    }
  }, [accessToken, joinCode, loadData, onWorkspaceJoined, setAccessToken, workspaceHeaders]);

  async function sendMessage(
    event: FormEvent<HTMLFormElement>,
    options?: { replyToMessageId?: string | null },
  ) {
    event.preventDefault();
    const content = messageDraft.trim();
    const replyToMessageId = options?.replyToMessageId ?? null;
    if (!content || sendingMessage || !team?.joined || !team.currentUserId) return;
    loadSeqRef.current += 1;
    setSendingMessage(true);
    setError("");
    const optimisticId = `pending-${Date.now()}`;
    const senderName = accountantProfile.fullName.trim() || "You";
    const optimisticMessage: TeamMessage = {
      id: optimisticId,
      sender_id: team.currentUserId,
      sender_role: role,
      sender_name: senderName,
      content,
      created_at: new Date().toISOString(),
      read_by: [senderName],
      read_by_ids: [team.currentUserId],
      reply_to_message_id: replyToMessageId,
    };
    pendingMessagesRef.current.set(optimisticId, optimisticMessage);
    setTeam((current) => current && current.joined
      ? { ...current, messages: [...(current.messages ?? []), optimisticMessage] }
      : current);
    setMessageDraft("");
    try {
      const response = await fetch("/api/team/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...workspaceHeaders },
        body: JSON.stringify({
          content,
          ...(replyToMessageId ? { replyToMessageId } : {}),
        }),
      });
      const result = await response.json() as { data?: TeamMessage; error?: string };
      if (!response.ok || !result.data) {
        throw new Error(result.error || "Could not send this message.");
      }
      const savedMessage = result.data;
      pendingMessagesRef.current.delete(optimisticId);
      const confirmedMessage: TeamMessage = {
        ...savedMessage,
        sender_role: savedMessage.sender_role || role,
        sender_name: savedMessage.sender_name || senderName,
        read_by: savedMessage.read_by ?? [savedMessage.sender_name || senderName],
        read_by_ids: savedMessage.read_by_ids ?? [team.currentUserId],
      };
      recentlySavedMessagesRef.current.set(savedMessage.id, confirmedMessage);
      window.setTimeout(() => {
        recentlySavedMessagesRef.current.delete(savedMessage.id);
      }, 30_000);
      loadSeqRef.current += 1;
      setTeam((current) => current && current.joined
        ? {
          ...current,
          messages: [...(current.messages ?? [])
            .filter((message) => message.id !== optimisticId && message.id !== savedMessage.id),
          confirmedMessage],
        }
        : current);
      await loadData();
    } catch (actionError: unknown) {
      pendingMessagesRef.current.delete(optimisticId);
      setTeam((current) => current && current.joined
        ? { ...current, messages: (current.messages ?? []).filter((message) => message.id !== optimisticId) }
        : current);
      setMessageDraft((current) => current || content);
      setError(actionError instanceof Error ? actionError.message : "Could not send this message.");
    } finally {
      setSendingMessage(false);
    }
  }

  async function forwardTeamMessage(sourceMessage: AccountantConversationMessage) {
    if (sendingMessage || !team?.joined || !team.currentUserId) return;
    loadSeqRef.current += 1;
    setSendingMessage(true);
    setError("");
    const optimisticId = `pending-forward-${Date.now()}`;
    const senderName = accountantProfile.fullName.trim() || "You";
    const optimisticMessage: TeamMessage = {
      id: optimisticId,
      sender_id: team.currentUserId,
      sender_role: role,
      sender_name: senderName,
      content: sourceMessage.content,
      created_at: new Date().toISOString(),
      read_by: [senderName],
      read_by_ids: [team.currentUserId],
      forwarded_from_message_id: sourceMessage.id,
    };
    pendingMessagesRef.current.set(optimisticId, optimisticMessage);
    setTeam((current) => current && current.joined
      ? { ...current, messages: [...(current.messages ?? []), optimisticMessage] }
      : current);
    try {
      const response = await fetch("/api/team/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...workspaceHeaders },
        body: JSON.stringify({
          content: sourceMessage.content,
          forwardedFromMessageId: sourceMessage.id,
        }),
      });
      const result = await response.json() as { data?: TeamMessage; error?: string };
      if (!response.ok || !result.data) {
        throw new Error(result.error || "Could not forward this message.");
      }
      const savedMessage = result.data;
      pendingMessagesRef.current.delete(optimisticId);
      const confirmedMessage: TeamMessage = {
        ...savedMessage,
        sender_role: savedMessage.sender_role || role,
        sender_name: savedMessage.sender_name || senderName,
        read_by: savedMessage.read_by ?? [savedMessage.sender_name || senderName],
        read_by_ids: savedMessage.read_by_ids ?? [team.currentUserId],
      };
      recentlySavedMessagesRef.current.set(savedMessage.id, confirmedMessage);
      window.setTimeout(() => {
        recentlySavedMessagesRef.current.delete(savedMessage.id);
      }, 30_000);
      loadSeqRef.current += 1;
      setTeam((current) => current && current.joined
        ? {
          ...current,
          messages: [...(current.messages ?? [])
            .filter((message) => message.id !== optimisticId && message.id !== savedMessage.id),
          confirmedMessage],
        }
        : current);
      await loadData();
    } catch (actionError: unknown) {
      pendingMessagesRef.current.delete(optimisticId);
      setTeam((current) => current && current.joined
        ? { ...current, messages: (current.messages ?? []).filter((message) => message.id !== optimisticId) }
        : current);
      setError(actionError instanceof Error ? actionError.message : "Could not forward this message.");
    } finally {
      setSendingMessage(false);
    }
  }

  async function saveMessageEdit(messageId: string, content: string) {
    if (working) throw new Error("Please wait for the current workspace action to finish.");
    loadSeqRef.current += 1;
    setWorking(true);
    setError("");
    try {
      const response = await fetch("/api/team/messages", {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...workspaceHeaders },
        body: JSON.stringify({ messageId, content }),
      });
      const result = await response.json() as { data?: { id: string; content: string }; error?: string };
      if (!response.ok || !result.data) {
        throw new Error(result.error || "Could not edit this message.");
      }
      setTeam((current) => current && current.joined
        ? {
          ...current,
          messages: (current.messages ?? []).map((message) => message.id === result.data!.id
            ? { ...message, content: result.data!.content }
            : message),
        }
        : current);
      setEditedMessageIds((current) => new Set(current).add(messageId));
      setEditingMessageId(null);
      setMessageDraft("");
    } finally {
      setWorking(false);
    }
  }

  async function toggleTeamMessagePin(messageId: string, pinned: boolean, replaceOldest = false) {
    loadSeqRef.current += 1;
    setPinReplacementMessageId(null);
    const currentPinned = (team?.messages ?? [])
      .filter((item): item is TeamMessage & { pinned_at: string } => Boolean(item.pinned_at))
      .sort((a, b) => Date.parse(a.pinned_at) - Date.parse(b.pinned_at));
    if (pinned && currentPinned.length >= 3 && !replaceOldest) {
      setPinReplacementMessageId(messageId);
      return;
    }

    const optimisticOldestId = pinned && replaceOldest && currentPinned.length >= 3 ? currentPinned[0]?.id ?? null : null;
    const optimisticPinnedAt = pinned ? new Date().toISOString() : null;
    setTeam((current) => current && current.joined
      ? {
        ...current,
        messages: (current.messages ?? []).map((item) => {
          if (item.id === optimisticOldestId) return { ...item, pinned_at: null };
          if (item.id === messageId) return { ...item, pinned_at: optimisticPinnedAt };
          return item;
        }),
      }
      : current);

    const response = await fetch("/api/team/messages", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...workspaceHeaders },
      body: JSON.stringify({
        action: "toggle-pin",
        messageId,
        pinned,
        ...(pinned && replaceOldest ? { replaceOldest: true } : {}),
      }),
    });
    const result = await response.json() as {
      data?: { pinned_at?: string | null; replaced_message_id?: string | null };
      error?: string;
      code?: string;
    };
    if (!response.ok) {
      if (pinned && response.status === 409 && (result.code === "PIN_LIMIT_REACHED" || result.error === "PIN_LIMIT_REACHED") && !replaceOldest) {
        await loadData();
        setPinReplacementMessageId(messageId);
        return;
      }
      setError(result.error || "Could not update the message pin.");
      await loadData();
      return;
    }
    await loadData();
  }

  async function deleteTeamMessage(messageId: string) {
    loadSeqRef.current += 1;
    const response = await fetch("/api/team/messages", {
      method: "DELETE",
      headers: { "Content-Type": "application/json", ...workspaceHeaders },
      body: JSON.stringify({ messageId }),
    });
    const result = await response.json() as { error?: string };
    if (!response.ok) throw new Error(result.error || "Could not delete the message.");
    setTeam((current) => current && current.joined
      ? { ...current, messages: (current.messages ?? []).filter((message) => message.id !== messageId) }
      : current);
  }

  async function submitTeamMessage(event: FormEvent<HTMLFormElement>) {
    if (!editingMessageId) {
      await sendMessage(event);
      return;
    }
    event.preventDefault();
    const content = messageDraft.trim();
    if (!content || working) return;
    try {
      await saveMessageEdit(editingMessageId, content);
    } catch (actionError: unknown) {
      setError(actionError instanceof Error ? actionError.message : "Could not edit this message.");
    }
  }

  function startEditingTeamMessage(message: TeamMessage) {
    setEditingMessageId(message.id);
    setMessageDraft(message.content);
    setError("");
  }

  function cancelEditingTeamMessage() {
    setEditingMessageId(null);
    setMessageDraft("");
  }

  useEffect(() => {
    if (editingMessageId) messageComposerRef.current?.focus();
  }, [editingMessageId]);

  async function loadNudgeRequestOptions() {
    if (role !== "manager" || !team?.joined || nudgeRequestOptionsLoadingRef.current) return;
    nudgeRequestOptionsLoadingRef.current = true;
    try {
      const response = await fetch("/api/team/accountant-requests", {
        cache: "no-store",
        headers: workspaceHeaders,
      });
      const result = await response.json() as {
        data?: { requests?: NudgeRequestOption[] };
        error?: string;
      };
      if (!response.ok || !Array.isArray(result.data?.requests)) {
        throw new Error(result.error || "Could not load Accountant requests for nudges.");
      }
      setNudgeRequestOptions(result.data.requests.filter((request) =>
        request.status !== "cancelled"
        && request.uploaded_count < request.required_document_count
      ));
    } catch (requestError: unknown) {
      setError(requestError instanceof Error
        ? requestError.message
        : "Could not load Accountant requests for nudges.");
    } finally {
      nudgeRequestOptionsLoadingRef.current = false;
    }
  }

  async function sendNudge(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const message = nudgeDraft.trim();
    if (!message || working) return;
    const requestId = nudgeRequestId || undefined;
    setWorking(true);
    setError("");
    setNudgeNotice("");
    try {
      const response = await fetch("/api/team/nudge", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...workspaceHeaders },
        body: JSON.stringify({
          message,
          type: notificationType,
          recipientId: notificationRecipientId || undefined,
          requestId,
        }),
      });
      const result = await response.json() as {
        data?: {
          sentCount?: number;
          pushDelivery?: {
            status?: string;
            sent?: number;
            failed?: number;
            recipientsWithoutSubscription?: number;
          };
        };
        error?: string;
      };
      if (!response.ok) throw new Error(result.error || "Could not send the nudge.");
      setNudgeDraft("");
      if (requestId) {
        setNudgeRequestId("");
        setNotificationRecipientId("");
      }
      const pushDelivery = result.data?.pushDelivery;
      const pushDeliveryNotice = pushDelivery?.status === "delivered"
        ? ` ${t("Background push accepted by the push service.")}`
        : pushDelivery?.status === "no_subscriptions"
          ? ` ${t("Background push not sent: the Accountant has no active device subscription.")}`
          : pushDelivery?.status === "not_configured"
            ? ` ${t("Background push is not configured on the server.")}`
            : pushDelivery
              ? ` ${t("Background push delivery failed.")}`
              : "";
      setNudgeNotice(`Notification sent to ${result.data?.sentCount ?? 0} accountant(s).${pushDeliveryNotice}`);
      await loadData();
    } catch (actionError: unknown) {
      setError(actionError instanceof Error ? actionError.message : "Could not send the nudge.");
    } finally {
      setWorking(false);
    }
  }

  const markNotificationsRead = useCallback(async (notificationId?: string) => {
    const response = await fetch(getWorkspaceNotificationsUrl(role), {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...workspaceHeaders },
      body: JSON.stringify(notificationId ? { id: notificationId } : {}),
    });
    const result = await response.json() as { error?: string };
    if (!response.ok) throw new Error(result.error || "Could not update notification status.");
    setNotifications((current) => current.map((item) =>
      !notificationId || item.id === notificationId ? { ...item, is_read: true } : item
    ));
  }, [role, workspaceHeaders]);

  async function markNotificationRead(notification: TeamNotification) {
    setError("");
    try {
      if (!notification.is_read) await markNotificationsRead(notification.id);
      if (notification.target_url) {
        try {
          const target = new URL(notification.target_url, window.location.origin);
          if (
            target.origin === window.location.origin
            && target.pathname === "/accountant"
            && target.searchParams.get("view") === "documents"
          ) {
            setAccountantView("documents");
            return;
          }
        } catch (targetError: unknown) {
          console.warn("Ignoring an invalid workspace notification destination:", targetError);
        }
      }
      if (role === "accountant" && (notification.type === "nudge" || notification.type === "reminder")) {
        setAccountantView("documents");
        return;
      }
      const targetId = notification.related_message_id
        ? `team-message-${notification.related_message_id}`
        : notification.related_file_id
          ? `team-file-${notification.related_file_id}`
          : notification.type === "nudge" || notification.type === "reminder" || notification.type === "update"
            ? "team-messages-card"
          : null;
      if (targetId) document.getElementById(targetId)?.scrollIntoView({ behavior: "smooth", block: "center" });
    } catch (actionError: unknown) {
      setError(actionError instanceof Error ? actionError.message : "Could not update notification status.");
    }
  }

  useEffect(() => {
    if (role !== "accountant" || !onWorkspaceChromeChange || !team?.joined || !team.workspace) return;
    onWorkspaceChromeChange({
      workspaceId: team.workspace.id,
      publicWorkspaceId: team.workspace.publicWorkspaceId || "WS-00001",
      workspaceName: team.workspace.name,
      accessCode: team.workspace.accessCode || "",
      qrCode: team.workspace.qrCode || "",
      userProfile: accountantProfile,
      notifications,
      onMarkNotificationsRead: markNotificationsRead,
    });
  }, [accountantProfile, markNotificationsRead, notifications, onWorkspaceChromeChange, role, team]);

  useEffect(() => {
    if (role !== "accountant" || team?.joined || !accessToken) return;
    let active = true;
    if (!joinOnly) {
      void fetch("/api/accountant/access-code", { cache: "no-store", headers: workspaceHeaders })
        .then(async (response) => {
          const result = await response.json() as {
            data?: { accessCode: string; qrCode: string; publicWorkspaceId: string };
            error?: string;
          };
          if (!response.ok || !result.data) {
            throw new Error(result.error || "Could not load your Accountant connection code.");
          }
          if (!active) return;
          setAccountantSelfAccess(result.data);
          onWorkspaceChromeChange?.({
            workspaceId: "",
            publicWorkspaceId: result.data.publicWorkspaceId,
            workspaceName: "Accountant account",
            accessCode: result.data.accessCode,
            qrCode: result.data.qrCode,
            userProfile: accountantProfile,
            notifications,
            onMarkNotificationsRead: markNotificationsRead,
          });
        })
        .catch((accessError: unknown) => {
          if (active) setError(accessError instanceof Error ? accessError.message : "Could not load your Accountant connection code.");
        });
    }

    if (!joinOnly || !onWorkspaceJoined || joiningAdditionalWorkspace) {
      return () => {
        active = false;
      };
    }

    const checkConnection = async () => {
      try {
        const accessRes = await fetch("/api/auth/manager-access", {
          cache: "no-store",
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        const accessJson = await accessRes.json() as {
          workspaces?: Array<{ managerId: string; role: string }>;
        };
        const connected = (accessJson.workspaces ?? []).find((ws) => ws.role === "accountant");
        if (active && connected) {
          await onWorkspaceJoined(connected.managerId);
        }
      } catch {
        // Ignore transient poll errors while waiting for Manager connection.
      }
    };
    const interval = window.setInterval(() => void checkConnection(), 4000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [accessToken, accountantProfile, joinOnly, joiningAdditionalWorkspace, markNotificationsRead, notifications, onWorkspaceChromeChange, onWorkspaceJoined, role, team?.joined, workspaceHeaders]);

  async function enablePushNotifications() {
    if (pushBusy) return;
    setPushBusy(true);
    setPushError("");
    try {
      const endpoint = await enableWorkspacePushNotifications(workspaceHeaders, pushPublicKey);
      setPushEnabled(true);
      setPushPermission(Notification.permission);
      setPushEndpoint(endpoint);
    } catch (pushActionError: unknown) {
      setPushError(pushActionError instanceof Error ? pushActionError.message : "Could not enable push notifications.");
    } finally {
      setPushBusy(false);
    }
  }

  async function disablePushNotifications() {
    if (pushBusy) return;
    setPushBusy(true);
    setPushError("");
    try {
      const localUnsubscribed = await disableWorkspacePushNotifications(workspaceHeaders, pushEndpoint);
      setPushEnabled(!localUnsubscribed);
      if (localUnsubscribed) {
        setPushEndpoint("");
      } else {
        setPushError("Push alerts were removed from this workspace, but this device could not unsubscribe. Try disabling again.");
      }
    } catch (pushActionError: unknown) {
      setPushError(pushActionError instanceof Error ? pushActionError.message : "Could not disable push notifications.");
    } finally {
      setPushBusy(false);
    }
  }

  function saveCustomSound(file: File | undefined) {
    if (!file) return;
    if (!file.type.startsWith("audio/") || file.size < 1 || file.size > 512 * 1024) {
      setPushError("Choose an audio file smaller than 512 KB.");
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => setPushError("Could not read the selected notification sound.");
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        setPushError("The selected notification sound could not be saved.");
        return;
      }
      try {
        window.localStorage.setItem("countadocs-workspace-custom-sound", reader.result);
        setCustomSound(reader.result);
        setPushError("");
      } catch (storageError: unknown) {
        setPushError(storageError instanceof Error ? storageError.message : "Could not save the selected notification sound.");
      }
    };
    reader.readAsDataURL(file);
  }

  async function copyInvitationCode() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard access is unavailable in this browser.");
      await navigator.clipboard.writeText(invitationCode);
      setJoinNotice("Invitation code copied.");
    } catch (copyError: unknown) {
      setError(copyError instanceof Error ? copyError.message : "Could not copy the invitation code.");
    }
  }

  function stopCamera() {
    cameraStreamRef.current?.getTracks().forEach((track) => track.stop());
    cameraStreamRef.current = null;
    setCameraActive(false);
  }

  async function scanWithCamera(target: "join" | "connect" = "join") {
    setError("");
    if (!supportsQrCamera()) {
      setError("QR scanning is not supported in this browser. Enter the access code manually or upload a QR image.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
      cameraStreamRef.current = stream;
      setCameraActive(true);
      const video = videoRef.current;
      if (!video) throw new Error("The camera preview is unavailable.");
      video.srcObject = stream;
      await video.play();
      const scan = async () => {
        if (!cameraStreamRef.current || !videoRef.current) return;
        try {
          const currentVideo = videoRef.current;
          if (!currentVideo.videoWidth || !currentVideo.videoHeight) {
            window.setTimeout(() => void scan(), 250);
            return;
          }
          const code = decodeQr(currentVideo, currentVideo.videoWidth, currentVideo.videoHeight);
          if (code) {
            const parsed = getInvitationCodeFromQr(code);
            if (target === "connect") setConnectAccountantCode(parsed);
            else setJoinCode(parsed);
            stopCamera();
            return;
          }
        } catch (scanError: unknown) {
          stopCamera();
          setError(scanError instanceof Error ? scanError.message : "Could not scan this QR code.");
          return;
        }
        window.setTimeout(() => void scan(), 250);
      };
      void scan();
    } catch (cameraError: unknown) {
      stopCamera();
      setError(cameraError instanceof Error ? cameraError.message : "Could not access the device camera.");
    }
  }

  async function scanUploadedQr(file: File, target: "join" | "connect" = "join") {
    if (!allowedQrImageTypes.has(file.type.toLowerCase())) {
      setError("Choose a PNG or JPG image containing the workspace QR code.");
      return;
    }
    let image: ImageBitmap | null = null;
    try {
      image = await createImageBitmap(file);
      const code = decodeQr(image, image.width, image.height);
      if (!code) throw new Error("No QR access code was found in that image.");
      const parsed = getInvitationCodeFromQr(code);
      if (target === "connect") setConnectAccountantCode(parsed);
      else setJoinCode(parsed);
      setError("");
    } catch (scanError: unknown) {
      setError(scanError instanceof Error ? scanError.message : "Could not scan the selected QR image.");
    } finally {
      image?.close();
    }
  }

  async function uploadAccountantDocument(file: File, type: string, requestId: string) {
    const formData = new FormData();
    formData.set("file", file);
    formData.set("document_type", type);
    formData.set("accountant_request_id", requestId);
    const response = await fetch("/api/accountant/documents", {
      method: "POST",
      headers: workspaceHeaders,
      body: formData,
    });
    const result = await response.json() as { data?: unknown; error?: string };
    if (!response.ok || !result.data) {
      throw new Error(result.error || `Could not upload ${file.name}.`);
    }
    await reloadAccountantDocuments();
  }

  async function deleteAccountantDocument(id: string) {
    const response = await fetch("/api/accountant/documents", {
      method: "DELETE",
      headers: { "Content-Type": "application/json", ...workspaceHeaders },
      body: JSON.stringify({ id }),
    });
    const result = await response.json() as {
      data?: {
        id: string;
        request: Pick<ConnectedAccountantRequest, "id" | "status" | "submitted_at"> | null;
      };
      error?: string;
    };
    if (!response.ok || !result.data) {
      throw new Error(result.error || "Could not remove this document.");
    }
    setAccountantDocuments((current) => current.filter((item) => item.id !== id));
    const updatedRequest = result.data.request;
    if (updatedRequest) {
      setAccountantRequests((current) => current.map((request) =>
        request.id === updatedRequest.id
          ? {
            ...request,
            status: updatedRequest.status,
            submitted_at: updatedRequest.submitted_at,
          }
          : request
      ));
    }
  }

  async function saveAccountantProfile(values: { fullName: string; recoveryPhone: string }) {
    const response = await fetch("/api/accountant/profile", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...workspaceHeaders },
      body: JSON.stringify(values),
    });
    const result = await response.json() as { data?: { fullName: string; recoveryPhone: string }; error?: string };
    if (!response.ok || !result.data) {
      throw new Error(result.error || "Could not save your profile.");
    }
    setAccountantProfile((current) => ({
      ...current,
      fullName: result.data!.fullName,
      recoveryPhone: result.data!.recoveryPhone,
    }));
  }

  function uploadFile(file: File, type = "other") {
    if (file.size < 1 || file.size > maximumUploadSize) {
      setError("Files must be between 1 byte and 25 MB.");
      return;
    }
    if (!allowedTypes.has(file.type.toLowerCase())) {
      setError("This file type is not supported.");
      return;
    }
    setError("");
    setUploadProgress(0);
    const formData = new FormData();
    formData.set("file", file);
    if (role === "accountant") formData.set("document_type", type);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", role === "accountant" ? "/api/accountant/documents" : "/api/team/files");
    xhr.setRequestHeader("Authorization", `Bearer ${accessToken}`);
    if (workspaceId) xhr.setRequestHeader("x-workspace-id", workspaceId);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) setUploadProgress(Math.round((event.loaded / event.total) * 100));
    };
    xhr.onload = () => {
      let result: { data?: unknown; error?: string };
      try {
        result = JSON.parse(xhr.responseText) as { data?: unknown; error?: string };
      } catch {
        setError("The server returned an invalid upload response.");
        setUploadProgress(null);
        return;
      }
      if (xhr.status < 200 || xhr.status >= 300 || !result.data) {
        setError(result.error || "Could not upload the selected file.");
      } else {
        if (role === "accountant") {
          setAccountantDocumentsLoading(true);
          void reloadAccountantDocuments()
            .then(() => {
              setError("");
            })
            .catch((loadError: unknown) => {
              setError(loadError instanceof Error ? loadError.message : "Could not load your documents.");
            })
            .finally(() => setAccountantDocumentsLoading(false));
        } else {
          void loadData();
        }
      }
      setUploadProgress(null);
    };
    xhr.onerror = () => {
      setError("The upload connection failed. Check your connection and try again.");
      setUploadProgress(null);
    };
    xhr.onabort = () => {
      setError("The file upload was cancelled.");
      setUploadProgress(null);
    };
    xhr.send(formData);
  }

  const activeInvitations = (team?.invitations ?? []).filter(isActiveInvitation);
  const unreadNotifications = notifications.filter((notification) => !notification.is_read).length;
  const browserPushSupported = typeof window !== "undefined"
    && "Notification" in window
    && "PushManager" in window
    && "serviceWorker" in navigator;
  const pushAlertsEnabled = pushEnabled && pushPermission === "granted" && Boolean(pushEndpoint);
  const pushControlDisabled = pushBusy
    || !browserPushSupported
    || !pushAvailable
    || pushPermission === "denied";
  const pushHelperText = pushPermission === "denied"
    ? "Blocked in browser settings — allow notifications for this site to enable."
    : !browserPushSupported
      ? "This browser does not support background push."
      : !pushAvailable
        ? "Push service is not configured."
        : "Enable alerts on each device. They can arrive with the site closed when browser and system notifications are allowed.";

  if (loading) {
    return <section aria-busy="true" className="team-workspace"><p role="status">{t("Loading workspace…")}</p></section>;
  }

  if (!team?.joined) {
    if (role === "manager") {
      return (
        <section className="team-workspace">
          <div className="team-heading">
            <div><div className="date-eyebrow">{t("WORKSPACE TEAM")}</div><h1>{t("Manage Accountants")}</h1><p className="page-subtitle">{t("Invite accountants and keep your team’s messages and files together.")}</p></div>
          </div>
          {error
            ? <p className="team-error" role="alert">{t(error)}</p>
            : <p className="team-error" role="alert">{t("Your Manager workspace could not be loaded. Sign in with an authorized Manager account and try again.")}</p>}
          <button className="secondary-button" onClick={() => void loadData(true)} type="button">{t("Retry")}</button>
        </section>
      );
    }

    if (workspaceId && !joinOnly) {
      return (
        <section className="team-workspace">
          <div className="team-heading">
            <div>
              <div className="date-eyebrow">{t("YOUR WORKSPACE")}</div>
              <h1>{t("Workspace")}</h1>
              <p className="page-subtitle">{t("Your selected workspace is saved. Sign in again to restore access without joining again.")}</p>
            </div>
          </div>
          {error && <p className="team-error" role="alert">{t(error)}</p>}
          <div className="team-action-row">
            <button className="secondary-button" onClick={() => window.location.reload()} type="button">{t("Retry")}</button>
            <a className="primary-button" href={`/?role=accountant&mode=login&workspaceId=${encodeURIComponent(workspaceId)}`}>{t("Sign in again")}</a>
          </div>
        </section>
      );
    }

    return (
      <section className="team-workspace team-accountant-join">
        <div className="team-join-account-row">
          <span>{t("Signed in as")} <strong>{accountEmail || t("your verified email")}</strong></span>
          {onSwitchAccount && <button className="team-text-button" onClick={onSwitchAccount} type="button">{t("Switch")}</button>}
        </div>
        <div className="team-join-heading">
          <div><div className="date-eyebrow">{t("ACCOUNTANT ACCESS")}</div><h1>{t("Verify Workspace Access")}</h1><p className="page-subtitle">{t("Verify with the QR code or 8-character code provided by your manager.")}</p></div>
          <span className="team-join-step">{t("Step 2 of 3")}</span>
        </div>
        {error && <p className="team-error" role="alert">{t(error)}</p>}
        {joinNotice && <p className="team-success" role="status">{t(joinNotice)}</p>}
        <form className="team-card team-join-card" onSubmit={(event) => { event.preventDefault(); void joinWorkspace(); }}>
          <div className="team-mobile-qr-options">
              <div aria-label={t("Workspace invitation method")} className="team-join-method-tabs" role="tablist">
                <button aria-selected={joinMethod === "scan"} onClick={() => setJoinMethod("scan")} role="tab" type="button">{t("Scan QR Photo")}</button>
                <button aria-selected={joinMethod === "code"} onClick={() => { stopCamera(); setJoinMethod("code"); }} role="tab" type="button">{t("Enter Code")}</button>
              </div>
              {joinMethod === "scan" && (
                <div className="team-mobile-qr-panel">
                  <label
                    className="team-qr-drop team-file-picker"
                    onDragOver={(event) => event.preventDefault()}
                    onDrop={(event) => {
                      event.preventDefault();
                      const file = event.dataTransfer.files[0];
                      if (file) void scanUploadedQr(file);
                    }}
                  >
                    <svg aria-hidden="true" fill="none" height="36" viewBox="0 0 24 24" width="36">
                      <path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 14h2v2h-2zM14 18h2v2h-2zM18 18h2v2h-2z" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" />
                    </svg>
                    <strong>{t("Drop a QR image here or browse")}</strong>
                    <small>{t("Supports PNG, JPG, screenshots, and camera photos")}</small>
                    <input accept="image/png,image/jpeg" aria-label={t("Browse for a QR invitation image")} onChange={(event) => { const file = event.target.files?.[0]; if (file) void scanUploadedQr(file); event.currentTarget.value = ""; }} type="file" />
                  </label>
                  <div className="team-qr-actions">
                    <label className="primary-button team-file-picker">
                      {t("Upload QR Picture")}
                      <input accept="image/png,image/jpeg" onChange={(event) => { const file = event.target.files?.[0]; if (file) void scanUploadedQr(file); event.currentTarget.value = ""; }} type="file" />
                    </label>
                    {showMobileQrOptions && supportsQrCamera() && (
                      <button className="secondary-button" disabled={working || cameraActive} onClick={() => void scanWithCamera()} type="button">
                        {t(cameraActive ? "Camera active" : "Take Photo")}
                      </button>
                    )}
                  </div>
                  {cameraActive && <div className="team-camera"><video autoPlay muted playsInline ref={videoRef} /><button className="secondary-button" onClick={stopCamera} type="button">{t("Stop camera")}</button></div>}
                  {isCompleteInvitationCode(joinCode) && <button className="primary-button" disabled={working} type="submit">{t(working ? "Joining…" : "Join Workspace")}</button>}
                </div>
              )}
              {joinMethod === "code" && (
                <div className="team-code-panel">
                  <label>{t("Manager's Workspace Code")}
                    <input autoCapitalize="characters" autoComplete="off" inputMode="text" maxLength={9} onChange={(event) => setJoinCode(formatInvitationCode(event.target.value))} placeholder="XXXX-XXXX" spellCheck={false} value={joinCode} />
                    <small>{t("Enter the 8-character workspace code your manager shared with you.")}</small>
                  </label>
                  <div className="team-action-row">
                    <button className="primary-button" disabled={working || !isCompleteInvitationCode(joinCode)} type="submit">{t(working ? "Joining…" : "Join Workspace")}</button>
                  </div>
                </div>
              )}
          </div>
        </form>
        {accountantSelfAccess && (
          <div className="team-card team-join-card" style={{ textAlign: "center", alignItems: "center" }}>
            <div className="team-card-heading" style={{ justifyContent: "center", textAlign: "center" }}>
              <div>
                <h2>{t("Share your Accountant QR or Access Code")}</h2>
                <p>{t("Or share this code with your Manager so they can connect you directly. Once connected, you will enter the workspace automatically.")}</p>
              </div>
            </div>
            <Image
              alt={t("QR code for your Accountant connection code")}
              height={160}
              src={accountantSelfAccess.qrCode}
              style={{ border: "1.5px solid #E5E7EB", borderRadius: "10px", padding: "6px", background: "#FFFFFF" }}
              unoptimized
              width={160}
            />
            <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", padding: "8px 12px", border: "1.5px dashed #1E6543", borderRadius: "8px", background: "#F7FBF8" }}>
              <span style={{ color: "#163826", fontSize: "18px", fontWeight: 800, letterSpacing: "2px", userSelect: "text" }}>
                {accountantSelfAccess.accessCode}
              </span>
              <button
                className="secondary-button"
                onClick={() => {
                  if (!navigator.clipboard?.writeText) return;
                  void navigator.clipboard.writeText(accountantSelfAccess.accessCode).then(() => {
                    setCopiedSelfAccessCode(true);
                    window.setTimeout(() => setCopiedSelfAccessCode(false), 2000);
                  });
                }}
                type="button"
              >
                {t(copiedSelfAccessCode ? "Copied!" : "Copy")}
              </button>
            </div>
          </div>
        )}
      </section>
    );
  }

  const currentUserId = team.currentUserId;
  const messages = team.messages ?? [];
  const members = team.members ?? [];
  const managerMember = members.find((member) => member.role === "manager");
  const managerName = managerMember?.name ?? team.workspace?.name ?? "Manager";
  const messageName = (userId: string) => members.find((member) => member.userId === userId)?.name ?? "Workspace member";

  return (
    <section className="team-workspace">
      <div className="team-heading">
        <div>
          <div className="date-eyebrow">
            {t(role === "manager" ? "WORKSPACE TEAM" : accountantView === "settings" ? "WORKSPACE PREFERENCES" : "YOUR WORKSPACE")}
          </div>
          <h1 className={role === "accountant" && (accountantView === "messages" || accountantView === "documents") ? "accountant-workspace-title" : undefined}>
            {role === "manager"
              ? t("Manage Accountants")
              : accountantView === "settings"
                ? t("Settings")
                : accountantView === "documents"
                  ? t("Documents")
                  : accountantView === "messages"
                    ? t("Messages")
                    : team.workspace?.name ?? t("Workspace")}
          </h1>
          <p className="page-subtitle">
            {role === "manager"
              ? t("Invite accountants and keep your team’s messages and files together.")
              : accountantView === "settings"
                ? t("Manage your CountaDocs workspace and profile.")
                : accountantView === "documents"
                  ? t("Browse and submit requested documents connected to your workspace.")
                  : t("Keep client conversations and document coordination together.")}
          </p>
        </div>
        <div className="team-heading-actions">
          {role === "manager" && (
            <button
              aria-expanded={settingsOpen}
              className="secondary-button"
              onClick={() => {
                setPushError("");
                setSettingsOpen((open) => !open);
              }}
              type="button"
            >
              {t(settingsOpen ? "Close settings" : "Settings")}
            </button>
          )}
          {role === "manager" && <span className="team-member-count">{members.length} {t(members.length === 1 ? "member" : "members")}</span>}
        </div>
      </div>

      {error && <p className="team-error" role="alert">{t(error)}</p>}
      {joinNotice && <p className="team-success" role="status">{t(joinNotice)}</p>}

      <div className={`team-grid${showAccountantNavigation ? " team-grid-accountant" : role === "accountant" ? " team-grid-accountant-content" : ""}`}>
        {showAccountantNavigation && (
          <nav aria-label={t("Accountant workspace sections")} className="team-accountant-nav">
            <button aria-pressed={accountantView === "messages"} className={accountantView === "messages" ? "active" : ""} onClick={() => setAccountantView("messages")} type="button">{t("Messages")}</button>
            <button aria-pressed={accountantView === "documents"} className={accountantView === "documents" ? "active" : ""} onClick={() => { setAccountantDocumentsLoading(true); setAccountantView("documents"); }} type="button">{t("Documents")}</button>
            <button aria-pressed={accountantView === "settings"} className={accountantView === "settings" ? "active" : ""} onClick={() => { setPushError(""); setAccountantView("settings"); }} type="button">{t("Settings")}</button>
          </nav>
        )}
        {settingsVisible && (
          role === "accountant" ? (
            <AccountantSettingsView
              email={accountantProfile.email || accountEmail || ""}
              fullName={accountantProfile.fullName}
              onSaveProfile={saveAccountantProfile}
              onSignOut={() => onSignOut?.()}
              onJoinAnotherWorkspace={onJoinAnotherWorkspace}
              publicWorkspaceId={team.workspace?.publicWorkspaceId || "WS-00001"}
              recoveryPhone={accountantProfile.recoveryPhone}
              signingOut={signingOut}
              workspaceName={team.workspace?.name || "Accounting workspace"}
            >
              <section aria-labelledby="team-settings-heading" className="content-card settings-card" style={{ marginTop: "20px" }}>
                <div className="card-heading">
                  <div>
                    <h2 id="team-settings-heading">{t("Notifications")}</h2>
                    <p>{t("Choose how you receive workspace updates.")}</p>
                  </div>
                </div>
                <div className="settings-fields">
                  <div className="team-settings-grid">
                    <label className="team-setting-option team-setting-toggle">
                      <span><strong>{t("In-app sound")}</strong><small>{t("Play a sound for activity while this site is open.")}</small></span>
                      <input
                        aria-label={t("In-app sound")}
                        checked={soundEnabled}
                        onChange={(event) => {
                          const enabled = event.target.checked;
                          setSoundEnabled(enabled);
                          try {
                            window.localStorage.setItem("countadocs-workspace-sound-enabled", String(enabled));
                          } catch (storageError: unknown) {
                            setPushError(storageError instanceof Error ? storageError.message : "Could not save the sound setting.");
                          }
                        }}
                        type="checkbox"
                      />
                    </label>
                    <div className="team-setting-option team-setting-push">
                      <span>
                        <strong>{t("Push alerts")}</strong>
                        <small>{t(pushHelperText)}</small>
                      </span>
                      <button
                        className="secondary-button"
                        disabled={pushControlDisabled}
                        onClick={() => void (pushAlertsEnabled ? disablePushNotifications() : enablePushNotifications())}
                        type="button"
                      >
                        {t(pushBusy ? "Saving…" : pushAlertsEnabled ? "Disable on this device" : "Enable on this device")}
                      </button>
                    </div>
                    {pushError && <p className="team-error" role="alert">{t(pushError)}</p>}
                  </div>
                </div>
              </section>
            </AccountantSettingsView>
          ) : (
            <section aria-labelledby="team-settings-heading" className="team-card team-settings-card">
              <div className="team-card-heading">
                <div><h2 id="team-settings-heading">{t("Notifications")}</h2><p>{t("Choose how you receive workspace updates.")}</p></div>
              </div>
              <div className="team-settings-grid">
                <div className="team-settings-summary">
                  <strong>{team.workspace?.name ?? t("Workspace")}</strong>
                  <span>{t("Signed in as")} {t(role)}</span>
                  <span>{members.length} {t("workspace")} {t(members.length === 1 ? "member" : "members")}</span>
                </div>
                <label className="team-setting-option team-setting-toggle">
                  <span><strong>{t("In-app sound")}</strong><small>{t("Play a sound for activity while this site is open.")}</small></span>
                  <input
                    aria-label={t("In-app sound")}
                    checked={soundEnabled}
                    onChange={(event) => {
                      const enabled = event.target.checked;
                      setSoundEnabled(enabled);
                      try {
                        window.localStorage.setItem("countadocs-workspace-sound-enabled", String(enabled));
                      } catch (storageError: unknown) {
                        setPushError(storageError instanceof Error ? storageError.message : "Could not save the sound setting.");
                      }
                    }}
                    type="checkbox"
                  />
                </label>
                <div className="team-setting-option team-setting-sound">
                  <span><strong>{t("Custom sound")}</strong><small>{t("Choose an audio file up to 512 KB. Browser playback rules apply.")}</small></span>
                  <div>
                    <label className="secondary-button team-file-picker">{t("Choose sound")}<input accept="audio/*" onChange={(event) => { saveCustomSound(event.target.files?.[0]); event.currentTarget.value = ""; }} type="file" /></label>
                    {customSound && (
                      <button
                        className="team-text-button"
                        onClick={() => {
                          try {
                            window.localStorage.removeItem("countadocs-workspace-custom-sound");
                            setCustomSound("");
                            setPushError("");
                          } catch (storageError: unknown) {
                            setPushError(storageError instanceof Error ? storageError.message : "Could not remove the custom sound.");
                          }
                        }}
                        type="button"
                      >
                        {t("Use default sound")}
                      </button>
                    )}
                  </div>
                </div>
                <div className="team-setting-option team-setting-push">
                  <span>
                    <strong>{t("Push alerts")}</strong>
                    <small>{t(pushHelperText)}</small>
                  </span>
                  <button
                    className="secondary-button"
                    disabled={pushControlDisabled}
                    onClick={() => void (pushAlertsEnabled ? disablePushNotifications() : enablePushNotifications())}
                    type="button"
                  >
                    {t(pushBusy ? "Saving…" : pushAlertsEnabled ? "Disable on this device" : "Enable on this device")}
                  </button>
                </div>
                {pushError && <p className="team-error" role="alert">{t(pushError)}</p>}
              </div>
            </section>
          )
        )}

        {role === "manager" && (
          <section className="team-card team-invitation-card">
            <div className="team-card-heading"><div><h2>{t("Accountant invitations")}</h2><p>{t("Generate one permanent XXXX-XXXX code and QR code for a specific accountant. It stays saved and can be revoked anytime.")}</p></div></div>
            <form className="team-invitation-form" onSubmit={(event) => { event.preventDefault(); void createInvitation(); }}>
              <label htmlFor="accountant-invitation-email">{t("Accountant email")}</label>
              <div>
                <input autoComplete="email" id="accountant-invitation-email" onChange={(event) => setInvitationEmail(event.target.value)} placeholder="accountant@example.com" required type="email" value={invitationEmail} />
                <button className="primary-button" disabled={working} type="submit">{t(working ? "Working…" : "Generate invitation")}</button>
              </div>
            </form>
            {invitationCode && (
              <div className="team-new-invitation">
                {invitationQr && <Image alt={t("QR code for the accountant invitation")} height={160} src={invitationQr} unoptimized width={160} />}
                <div className="team-invitation-code"><strong>{invitationCode}</strong><button className="secondary-button" onClick={() => void copyInvitationCode()} type="button">{t("Copy code")}</button></div>
                {invitationQr && <a className="secondary-button" download="accountant-invitation.png" href={invitationQr}>{t("Download QR")}</a>}
                <p>{t("Share this permanent QR code or code only with the accountant you want to add.")}</p>
              </div>
            )}
            <div className="team-invitation-list">
              {activeInvitations.map((invitation) => (
                <div className="team-invitation-row" key={invitation.id}>
                  <span>
                    <strong>
                      {invitation.invitee_email ?? "Unassigned invitation"}
                      {invitation.access_code ? ` · ${invitation.access_code}` : ""}
                    </strong>
                    <small>{invitation.uses_count}/{invitation.max_uses} {t("verified")} · {t("Permanent")}</small>
                  </span>
                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    {invitation.qr_code && (
                      <a className="team-text-button" download={`accountant-invitation-${invitation.access_code || invitation.id}.png`} href={invitation.qr_code}>
                        {t("Download QR")}
                      </a>
                    )}
                    <button className="team-text-button" disabled={working} onClick={() => void revokeInvitation(invitation.id)} type="button">{t("Revoke")}</button>
                  </div>
                </div>
              ))}
              {activeInvitations.length === 0 && <p className="team-muted">{t("No active invitations.")}</p>}
            </div>
            <div className="manager-accountant-connect">
              <h3>{t("Connect an Accountant using their code")}</h3>
              <p>{t("Scan or upload the Accountant’s QR code, or enter their written access code. Both methods connect to the exact same Accountant workspace.")}</p>
              <form onSubmit={(event) => { event.preventDefault(); void connectAccountantByCode(); }}>
                <label htmlFor="connect-accountant-email">{t("Accountant email (optional verification)")}</label>
                <input
                  autoComplete="email"
                  id="connect-accountant-email"
                  onChange={(event) => setConnectAccountantEmail(event.target.value)}
                  placeholder={t("accountant@example.com (optional)")}
                  type="email"
                  value={connectAccountantEmail}
                />
                <label htmlFor="accountant-connection-code">{t("Accountant access code or pasted QR content")}</label>
                <input
                  autoCapitalize="characters"
                  autoComplete="off"
                  id="accountant-connection-code"
                  inputMode="text"
                  onChange={(event) => setConnectAccountantCode(formatInvitationCode(extractInvitationCode(event.target.value)))}
                  placeholder="XXXX-XXXX"
                  spellCheck={false}
                  value={connectAccountantCode}
                />
                <div className="team-action-row">
                  <button className="primary-button" disabled={working || !isCompleteInvitationCode(connectAccountantCode)} type="submit">
                    {t(working ? "Connecting…" : "Connect Accountant")}
                  </button>
                  {supportsQrCamera() && (
                    <button className="secondary-button" disabled={working || cameraActive} onClick={() => void scanWithCamera("connect")} type="button">
                      {t("Scan QR")}
                    </button>
                  )}
                  <label className="secondary-button team-file-picker">
                    {t("Upload QR image")}
                    <input
                      accept="image/png,image/jpeg"
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        if (file) void scanUploadedQr(file, "connect");
                        event.currentTarget.value = "";
                      }}
                      type="file"
                    />
                  </label>
                </div>
                {cameraActive && (
                  <div className="team-camera">
                    <video autoPlay muted playsInline ref={videoRef} />
                    <button className="secondary-button" onClick={stopCamera} type="button">{t("Stop camera")}</button>
                  </div>
                )}
              </form>
              {connectAccountantNotice && <p className="team-success" role="status">{t(connectAccountantNotice)}</p>}
            </div>
          </section>
        )}

        {role === "manager" && (
          <section className="team-card">
            <div className="team-card-heading"><div><h2>{t("Accountants")}</h2><p>{t("People who can access this workspace.")}</p></div></div>
            <div className="team-member-list">
              {members.filter((member) => member.role === "accountant").map((member) => (
                <div className="team-member-row" key={member.userId}>
                  <span className="team-member-avatar">{member.name.slice(0, 1).toUpperCase()}</span>
                  <span><strong>{member.name}</strong><small>{member.email || t("Accountant")}{member.joinedAt ? ` · ${t("Joined")} ${formatTime(member.joinedAt, locale)}` : ""}</small></span>
                </div>
              ))}
              {members.filter((member) => member.role === "accountant").length === 0 && <p className="team-muted">{t("Accountants who accept an invitation will appear here.")}</p>}
            </div>
          </section>
        )}

        {role === "manager" && team?.joined && team.workspace?.id && accessToken && (
          <ManagerAccountantRequests
            accessToken={accessToken}
            headers={workspaceHeaders}
            managerId={team.workspace.id}
            refreshSignal={requestsRefreshSignal}
          />
        )}

        {(role === "manager" || accountantView === "messages") && (
          role === "accountant" ? (
            <AccountantMessagesView
              currentRole={role}
              currentUserId={currentUserId}
              managerName={managerName}
              messages={messages}
              onEditMessage={saveMessageEdit}
              onForwardMessage={forwardTeamMessage}
              onTogglePin={(messageId, pinned) => toggleTeamMessagePin(messageId, pinned)}
              onDeleteMessage={deleteTeamMessage}
              messageDraft={messageDraft}
              onMessageDraftChange={setMessageDraft}
              onSend={(event, options) => void sendMessage(event, options)}
              sending={sendingMessage}
              workspaceName={team.workspace?.name ?? "Workspace"}
            />
          ) : (
            <section className="team-card team-messages-card" id="team-messages-card">
              <div className="team-card-heading"><div><h2>{t("Workspace messages")}</h2><p>{t("One shared conversation for your team.")} {unreadNotifications > 0 ? `${unreadNotifications} ${t("unread notification(s).")}` : ""}</p></div></div>
              <div aria-live="polite" className="team-message-list">
                {messages.map((message) => {
                  const isOwnMessage = message.sender_role
                    ? message.sender_id === currentUserId && message.sender_role === role
                    : message.sender_id === currentUserId;
                  const readBy = message.read_by.filter((name) => name !== message.sender_name);
                  const isMessageRead = typeof message.is_read === "boolean"
                    ? message.is_read
                    : readBy.length > 0;
                  return (
                    <article className={`team-message${isOwnMessage ? " own" : ""}${editingMessageId === message.id ? " message-editing" : ""}`} id={`team-message-${message.id}`} key={message.id}>
                      <div className="team-message-meta"><strong>{message.sender_name}</strong><time dateTime={message.created_at}>{formatTime(message.created_at, locale)}</time></div>
                      {isOwnMessage && (
                        <button
                          className="team-message-edit-button"
                          onClick={() => startEditingTeamMessage(message)}
                          type="button"
                        >
                          {t("Edit")}
                        </button>
                      )}
                      <p>{message.content}</p>
                      {!isOwnMessage && (
                        <span aria-label={t("Read")} className="team-read-status read">
                          <span aria-hidden="true">✓✓</span>
                        </span>
                      )}
                      {editedMessageIds.has(message.id) && <small className="message-edited-label">{t("(edited)")}</small>}
                      {isOwnMessage && (
                        <span aria-label={t(isMessageRead ? "Read" : "Sent")} className={`team-read-status${isMessageRead ? " read" : ""}`}>
                          <span aria-hidden="true">✓✓</span>
                          {readBy.length > 0 ? ` ${t("Read by")} ${readBy.join(", ")}` : ""}
                        </span>
                      )}
                    </article>
                  );
                })}
                {messages.length === 0 && <p className="team-muted">{t("No team messages yet. Send the first message.")}</p>}
              </div>
              {editingMessageId && (
                <div className="message-editing-bar" role="status">
                  <strong>{t("Editing message")}</strong>
                  <span>{messages.find((message) => message.id === editingMessageId)?.content}</span>
                  <button aria-label={t("Cancel editing")} onClick={cancelEditingTeamMessage} title={t("Cancel editing")} type="button">×</button>
                </div>
              )}
              <form className="team-compose" onSubmit={(event) => void submitTeamMessage(event)}>
                <textarea
                  aria-label={t(editingMessageId ? "Edit message" : "Write a message to your team")}
                  maxLength={4000}
                  onChange={(event) => setMessageDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      event.currentTarget.form?.requestSubmit();
                      return;
                    }
                    if (event.key === "Escape" && editingMessageId) cancelEditingTeamMessage();
                  }}
                  placeholder={t(editingMessageId ? "Edit message…" : "Write a message to your team…")}
                  ref={messageComposerRef}
                  value={messageDraft}
                />
                <button className="primary-button" disabled={working || !messageDraft.trim()} type="submit">
                  {t(editingMessageId ? "Save edit" : "Send message")}
                </button>
              </form>
            </section>
          )
        )}

        {role === "manager" && (
          <section className="team-card">
            <div className="team-card-heading"><div><h2>{t("Send a nudge")}</h2><p>{t("Send an immediate notification to accountants in this workspace, or link it to a document request.")}</p></div></div>
            <form className="team-nudge-form" onSubmit={(event) => void sendNudge(event)}>
              <textarea maxLength={500} onChange={(event) => setNudgeDraft(event.target.value)} placeholder={t("Add a short message…")} value={nudgeDraft} />
              <div className="team-nudge-controls">
                <select
                  aria-label={t("Document request")}
                  className="team-nudge-request-select"
                  onChange={(event) => {
                    const selectedRequestId = event.target.value;
                    const selectedRequest = nudgeRequestOptions.find((request) => request.id === selectedRequestId);
                    setNudgeRequestId(selectedRequestId);
                    setNotificationRecipientId(selectedRequest?.accountant_id ?? "");
                  }}
                  onFocus={() => void loadNudgeRequestOptions()}
                  value={nudgeRequestId}
                >
                  <option value="">{t("General nudge (not linked to a request)")}</option>
                  {nudgeRequestOptions.map((request) => {
                    const accountantName = team?.members?.find((member) => member.userId === request.accountant_id)?.name
                      ?? t("Accountant");
                    const clientName = request.client?.company_name || request.client?.name || "";
                    const clientLabel = clientName ? ` · ${clientName}` : "";
                    const deadline = request.deadline_at ? ` · ${formatTime(request.deadline_at, locale)}` : "";
                    return (
                      <option key={request.id} value={request.id}>
                        {`${request.label}${clientLabel} · ${accountantName}${deadline}`}
                      </option>
                    );
                  })}
                </select>
                <select onChange={(event) => setNotificationType(event.target.value as "nudge" | "reminder" | "update")} value={notificationType}>
                  <option value="nudge">{t("Nudge")}</option>
                  <option value="reminder">{t("Reminder")}</option>
                  <option value="update">{t("Important update")}</option>
                </select>
                <select
                  disabled={Boolean(nudgeRequestId)}
                  onChange={(event) => setNotificationRecipientId(event.target.value)}
                  value={notificationRecipientId}
                >
                  <option value="">{t("All accountants")}</option>
                  {members.filter((member) => member.role === "accountant").map((member) => (
                    <option key={member.userId} value={member.userId}>{member.name}</option>
                  ))}
                </select>
              </div>
              <button className="secondary-button" disabled={working || !nudgeDraft.trim()} type="submit">
                {t(working ? "Sending…" : notificationType === "reminder" ? "Send reminder" : notificationType === "update" ? "Send update" : "Send nudge")}
              </button>
            </form>
            {nudgeNotice && <p className="team-success" role="status">{t(nudgeNotice)}</p>}
          </section>
        )}

        {(role === "manager" || accountantView === "documents") && (
          role === "accountant" ? (
            <AccountantDocumentsView
              accountantRequests={accountantRequests}
              accountantDocuments={accountantDocuments}
              documentTypes={accountantDocumentTypes}
              focusFileId={focusFileId}
              loading={accountantDocumentsLoading}
              requestSyncMessage={accountantRequestSyncMessage}
              requestSyncWorkspaceOptions={accountantRequestWorkspaceOptions}
              onDeleteAccountantDocument={deleteAccountantDocument}
              onUploadFile={uploadAccountantDocument}
            />
          ) : (
            <section className="team-card team-files-card">
              <div className="team-card-heading"><div><h2>{t("Shared workspace files")}</h2><p>{t("Private files available only to this workspace.")}</p></div>
                <label className={`secondary-button team-file-picker${uploadProgress !== null ? " disabled" : ""}`}>{t("Upload file")}<input accept={Array.from(allowedTypes).join(",")} disabled={uploadProgress !== null} onChange={(event) => { const file = event.target.files?.[0]; if (file) uploadFile(file); event.currentTarget.value = ""; }} type="file" /></label>
              </div>
              {uploadProgress !== null && <div aria-label={`${t("Upload progress")}: ${uploadProgress}%`} aria-valuemax={100} aria-valuemin={0} aria-valuenow={uploadProgress} className="team-progress" role="progressbar"><span style={{ width: `${uploadProgress}%` }} /></div>}
              <div className="team-file-list">
                {files.map((file) => (
                  <div className="team-file-row" id={`team-file-${file.id}`} key={file.id}>
                    <span className="team-file-icon" aria-hidden="true">▤</span>
                    <span><strong>{file.file_name}</strong><small>{messageName(file.uploaded_by)} · {formatFileSize(Number(file.size_bytes))} · {formatTime(file.created_at, locale)}</small></span>
                    {file.signed_url && <a className="team-text-button" href={file.signed_url} rel="noreferrer" target="_blank">{t("Download")}</a>}
                  </div>
                ))}
                {files.length === 0 && <p className="team-muted">{t("No shared workspace files yet.")}</p>}
              </div>
            </section>
          )
        )}

        {role === "manager" && <section className="team-card">
          <div className="team-card-heading"><div><h2>{t("Notifications")}</h2><p>{t("Messages, nudges, and file updates for this account.")}</p></div></div>
          <div className="team-notification-list">
            {notifications.map((notification) => (
              <button
                className={`team-notification${notification.is_read ? "" : " unread"}${notification.type === "nudge" || notification.type === "reminder" ? " deadline-reminder" : ""}${isOverdueWorkspaceNotification(notification) ? " deadline-overdue" : ""}`}
                key={notification.id}
                onClick={() => void markNotificationRead(notification)}
                type="button"
              >
                <strong>{t(notification.title)}</strong><span>{t(notification.message)}</span><time dateTime={notification.created_at}>{formatTime(notification.created_at, locale)}</time>
              </button>
            ))}
            {notifications.length === 0 && <p className="team-muted">{t("No workspace notifications.")}</p>}
          </div>
        </section>}
      </div>
      {pinReplacementMessageId && (
        <div
          className="modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setPinReplacementMessageId(null);
          }}
        >
          <section
            aria-describedby="accountant-replace-oldest-pin-description"
            aria-labelledby="accountant-replace-oldest-pin-title"
            aria-modal="true"
            className="request-modal pin-replacement-modal"
            role="alertdialog"
          >
            <div className="modal-heading">
              <div>
                <span className="modal-icon">📌</span>
                <h2 id="accountant-replace-oldest-pin-title">{t("Replace oldest pin?")}</h2>
                <p id="accountant-replace-oldest-pin-description">{t("Your pin will replace the oldest one.")}</p>
              </div>
            </div>
            <div className="modal-actions">
              <button className="cancel-button" onClick={() => setPinReplacementMessageId(null)} type="button">
                {t("Cancel")}
              </button>
              <button
                className="primary-button"
                onClick={() => void toggleTeamMessagePin(pinReplacementMessageId, true, true)}
                type="button"
              >
                {t("Continue")}
              </button>
            </div>
          </section>
        </div>
      )}
    </section>
  );
}
