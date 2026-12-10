"use client";

import QRCode from "qrcode";
import jsQR from "jsqr";
import Image from "next/image";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { getServerManagedAccessToken, getSupabaseClient } from "@/lib/supabase";

type TeamRole = "manager" | "accountant";
type TeamMember = { userId: string; name: string; role: TeamRole; joinedAt?: string };
type TeamMessage = {
  id: string;
  sender_id: string;
  sender_role: TeamRole;
  sender_name: string;
  content: string;
  created_at: string;
  read_by: string[];
  read_by_ids: string[];
};
type TeamInvitation = {
  id: string;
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
type TeamNotification = {
  id: string;
  sender_id: string;
  type: "message" | "nudge" | "file";
  title: string;
  message: string;
  related_message_id: string | null;
  related_file_id: string | null;
  is_read: boolean;
  created_at: string;
};
type TeamData = {
  joined: boolean;
  role: TeamRole;
  currentUserId: string;
  workspace?: { id: string; name: string; conversationId: string };
  members?: TeamMember[];
  messages?: TeamMessage[];
  files?: TeamFile[];
  invitations?: TeamInvitation[];
};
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
const maximumUploadSize = 20 * 1024 * 1024;
const maximumQrImageDimension = 1200;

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
    const invite = url.searchParams.get("invite");
    if (invite) return invite;
  } catch {
    // A manually entered code is not a URL.
  }
  return text;
}

function isActiveInvitation(invitation: TeamInvitation) {
  return !invitation.revoked_at
    && Date.parse(invitation.expires_at) > Date.now()
    && invitation.uses_count < invitation.max_uses;
}

function formatTime(value: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

function formatFileSize(size: number) {
  return size < 1024 * 1024
    ? `${Math.max(1, Math.round(size / 1024))} KB`
    : `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export default function WorkspaceTeam({
  role,
  accessToken: initialAccessToken,
  workspaceId,
  joinOnly = false,
  onWorkspaceJoined,
  focusMessageId,
  focusFileId,
}: {
  role: TeamRole;
  accessToken?: string;
  workspaceId?: string | null;
  joinOnly?: boolean;
  onWorkspaceJoined?: (managerId: string) => void | Promise<void>;
  focusMessageId?: string | null;
  focusFileId?: string | null;
}) {
  const [accessToken, setAccessToken] = useState(initialAccessToken ?? "");
  const [team, setTeam] = useState<TeamData | null>(null);
  const [notifications, setNotifications] = useState<TeamNotification[]>([]);
  const [files, setFiles] = useState<TeamFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const [invitationCode, setInvitationCode] = useState("");
  const [invitationQr, setInvitationQr] = useState("");
  const [joinCode, setJoinCode] = useState(() =>
    typeof window === "undefined" ? "" : new URLSearchParams(window.location.search).get("invite") ?? ""
  );
  const [joinNotice, setJoinNotice] = useState("");
  const [messageDraft, setMessageDraft] = useState("");
  const [nudgeDraft, setNudgeDraft] = useState("");
  const [nudgeNotice, setNudgeNotice] = useState("");
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [cameraActive, setCameraActive] = useState(false);
  const [joinAnotherOpen, setJoinAnotherOpen] = useState(false);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const autoJoinAttemptedRef = useRef(false);
  const workspaceHeaders = useMemo(() => {
    const headers: Record<string, string> = {};
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    if (workspaceId) headers["x-workspace-id"] = workspaceId;
    return headers;
  }, [accessToken, workspaceId]);

  useEffect(() => {
    if (initialAccessToken) return;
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
    if (showLoading) setLoading(true);
    try {
      const teamResponse = await fetch("/api/team", {
        cache: "no-store",
        headers: workspaceHeaders,
      });
      const teamResult = await teamResponse.json() as { data?: TeamData; error?: string };
      if (!teamResponse.ok || !teamResult.data) {
        throw new Error(teamResult.error || "Could not load the workspace.");
      }

      const loadedTeam = teamResult.data;
      setTeam(loadedTeam);
      setError("");
      if (!loadedTeam.joined) {
        setNotifications([]);
        setFiles([]);
        return;
      }

      const [notificationResponse, fileResponse] = await Promise.all([
        fetch("/api/team/notifications", {
          cache: "no-store",
          headers: workspaceHeaders,
        }),
        fetch("/api/team/files", {
          cache: "no-store",
          headers: workspaceHeaders,
        }),
      ]);
      const [notificationResult, fileResult] = await Promise.all([
        notificationResponse.json() as Promise<{ data?: TeamNotification[]; error?: string }>,
        fileResponse.json() as Promise<{ data?: TeamFile[]; error?: string }>,
      ]);
      if (!notificationResponse.ok || !notificationResult.data) {
        throw new Error(notificationResult.error || "Could not load workspace notifications.");
      }
      if (!fileResponse.ok || !fileResult.data) {
        throw new Error(fileResult.error || "Could not load shared workspace files.");
      }
      const unreadMessageNotifications = notificationResult.data.some((notification) =>
        notification.type === "message" && !notification.is_read
      );
      if (unreadMessageNotifications) {
        const readResponse = await fetch("/api/team/notifications", {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            ...workspaceHeaders,
          },
          body: JSON.stringify({ type: "message" }),
        });
        const readResult = await readResponse.json() as { error?: string };
        if (!readResponse.ok) throw new Error(readResult.error || "Could not mark message notifications as read.");
      }
      setNotifications(notificationResult.data.map((notification) =>
        notification.type === "message" ? { ...notification, is_read: true } : notification
      ));
      setFiles(fileResult.data);

      const unseenMessages = (loadedTeam.messages ?? []).some((message) =>
        message.sender_id !== loadedTeam.currentUserId
        && !message.read_by_ids.includes(loadedTeam.currentUserId)
      );
      if (unseenMessages) {
        const readResponse = await fetch("/api/team/messages", {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            ...workspaceHeaders,
          },
          body: JSON.stringify({}),
        });
        const readResult = await readResponse.json() as { error?: string };
        if (!readResponse.ok) throw new Error(readResult.error || "Could not mark team messages as read.");
        setTeam((current) => current && current.joined
          ? {
            ...current,
            messages: (current.messages ?? []).map((message) => message.sender_id !== current.currentUserId
              ? { ...message, read_by_ids: Array.from(new Set([...message.read_by_ids, current.currentUserId])) }
              : message),
          }
          : current);
      }
    } catch (loadError: unknown) {
      setError(loadError instanceof Error ? loadError.message : "Could not load the workspace.");
    } finally {
      setLoading(false);
    }
  }, [accessToken, joinOnly, workspaceHeaders]);

  useEffect(() => {
    let active = true;
    const loadInitialData = async () => {
      await Promise.resolve();
      if (!active) return;
      if (joinOnly) {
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
    if (!team?.joined) return;
    const targetId = focusMessageId
      ? `team-message-${focusMessageId}`
      : focusFileId
        ? `team-file-${focusFileId}`
        : null;
    if (!targetId) return;
    const animationFrame = window.requestAnimationFrame(() => {
      document.getElementById(targetId)?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => window.cancelAnimationFrame(animationFrame);
  }, [team?.joined, team?.messages, files, focusMessageId, focusFileId]);

  useEffect(() => {
    const workspaceId = team?.workspace?.id;
    if (!team?.joined || !workspaceId) return;
    const supabase = getSupabaseClient();
    if (!supabase) return;
    supabase.realtime.setAuth(accessToken);
    const channel = supabase
      .channel(`workspace-team:${workspaceId}:${team.currentUserId}`)
      .on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "workspace_messages",
        filter: `manager_id=eq.${workspaceId}`,
      }, () => void loadData())
      .on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "workspace_notifications",
        filter: `recipient_id=eq.${team.currentUserId}`,
      }, () => void loadData())
      .on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "workspace_files",
        filter: `manager_id=eq.${workspaceId}`,
      }, () => void loadData())
      .on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "workspace_members",
        filter: `manager_id=eq.${workspaceId}`,
      }, () => void loadData())
      .subscribe((status, subscribeError) => {
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          setError(subscribeError?.message || "Live team updates are unavailable. Refresh to check for changes.");
        }
      });

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [accessToken, loadData, team?.currentUserId, team?.joined, team?.workspace?.id]);

  useEffect(() => () => {
    cameraStreamRef.current?.getTracks().forEach((track) => track.stop());
  }, []);

  async function createInvitation() {
    setWorking(true);
    setError("");
    try {
      const response = await fetch("/api/team/invitations", {
        method: "POST",
        headers: workspaceHeaders,
      });
      const result = await response.json() as { code?: string; invitationUrl?: string; error?: string };
      if (!response.ok || !result.code || !result.invitationUrl) {
        throw new Error(result.error || "Could not create an invitation.");
      }
      const qr = await QRCode.toDataURL(result.invitationUrl, {
        errorCorrectionLevel: "M",
        margin: 2,
        width: 240,
      });
      setInvitationCode(result.code.match(/.{1,4}/g)?.join("-") ?? result.code);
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

  const joinWorkspace = useCallback(async (codeValue = joinCode) => {
    const code = extractInvitationCode(codeValue);
    setWorking(true);
    setError("");
    setJoinNotice("");
    try {
      const response = await fetch("/api/team/join", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...workspaceHeaders },
        body: JSON.stringify({ code }),
      });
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
  }, [joinCode, loadData, onWorkspaceJoined, workspaceHeaders]);

  useEffect(() => {
    if (role !== "accountant" || !team || autoJoinAttemptedRef.current) return;
    const invite = new URLSearchParams(window.location.search).get("invite");
    if (!invite) return;
    autoJoinAttemptedRef.current = true;
    void Promise.resolve().then(() => joinWorkspace(invite));
  }, [joinWorkspace, role, team]);

  async function sendMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const content = messageDraft.trim();
    if (!content || working) return;
    setWorking(true);
    setError("");
    try {
      const response = await fetch("/api/team/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...workspaceHeaders },
        body: JSON.stringify({ content }),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error || "Could not send this message.");
      setMessageDraft("");
      await loadData();
    } catch (actionError: unknown) {
      setError(actionError instanceof Error ? actionError.message : "Could not send this message.");
    } finally {
      setWorking(false);
    }
  }

  async function sendNudge(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const message = nudgeDraft.trim();
    if (!message || working) return;
    setWorking(true);
    setError("");
    setNudgeNotice("");
    try {
      const response = await fetch("/api/team/nudge", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...workspaceHeaders },
        body: JSON.stringify({ message }),
      });
      const result = await response.json() as { data?: { sentCount?: number }; error?: string };
      if (!response.ok) throw new Error(result.error || "Could not send the nudge.");
      setNudgeDraft("");
      setNudgeNotice(`Nudge sent to ${result.data?.sentCount ?? 0} accountant(s).`);
      await loadData();
    } catch (actionError: unknown) {
      setError(actionError instanceof Error ? actionError.message : "Could not send the nudge.");
    } finally {
      setWorking(false);
    }
  }

  async function markNotificationRead(notification: TeamNotification) {
    if (notification.is_read) return;
    setError("");
    try {
      const response = await fetch("/api/team/notifications", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...workspaceHeaders },
        body: JSON.stringify({ id: notification.id }),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error || "Could not update notification status.");
      setNotifications((current) => current.map((item) => item.id === notification.id ? { ...item, is_read: true } : item));
      const targetId = notification.related_message_id
        ? `team-message-${notification.related_message_id}`
        : notification.related_file_id
          ? `team-file-${notification.related_file_id}`
          : null;
      if (targetId) document.getElementById(targetId)?.scrollIntoView({ behavior: "smooth", block: "center" });
    } catch (actionError: unknown) {
      setError(actionError instanceof Error ? actionError.message : "Could not update notification status.");
    }
  }

  async function copyInvitationCode() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard access is unavailable in this browser.");
      await navigator.clipboard.writeText(invitationCode.replace(/-/g, ""));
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

  async function scanWithCamera() {
    setError("");
    if (!navigator.mediaDevices?.getUserMedia) {
      setError("QR scanning is not supported in this browser. Enter the invitation code manually.");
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
            setJoinCode(extractInvitationCode(code));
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

  async function scanUploadedQr(file: File) {
    let image: ImageBitmap | null = null;
    try {
      image = await createImageBitmap(file);
      const code = decodeQr(image, image.width, image.height);
      if (!code) throw new Error("No invitation QR code was found in that image.");
      setJoinCode(extractInvitationCode(code));
      setError("");
    } catch (scanError: unknown) {
      setError(scanError instanceof Error ? scanError.message : "Could not scan the selected QR image.");
    } finally {
      image?.close();
    }
  }

  function uploadFile(file: File) {
    if (file.size < 1 || file.size > maximumUploadSize) {
      setError("Files must be between 1 byte and 20 MB.");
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
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/team/files");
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
        void loadData();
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
  const currentUserId = team?.currentUserId;

  if (loading) {
    return <section aria-busy="true" className="team-workspace"><p role="status">Loading workspace…</p></section>;
  }

  if (!team?.joined) {
    return (
      <section className="team-workspace">
        <div className="team-heading">
          <div><div className="date-eyebrow">ACCOUNTANT ACCESS</div><h1>Join a manager workspace</h1><p className="page-subtitle">Scan a manager invitation QR code or enter its code to join securely.</p></div>
        </div>
        {error && <p className="team-error" role="alert">{error}</p>}
        {joinNotice && <p className="team-success" role="status">{joinNotice}</p>}
        <form className="team-card team-join-card" onSubmit={(event) => { event.preventDefault(); void joinWorkspace(); }}>
          <label>Invitation code
            <input autoComplete="off" onChange={(event) => setJoinCode(event.target.value)} placeholder="Enter code from your manager" value={joinCode} />
          </label>
          <div className="team-action-row">
            <button className="primary-button" disabled={working || !joinCode.trim()} type="submit">{working ? "Joining…" : "Join workspace"}</button>
            <button className="secondary-button" disabled={working || cameraActive} onClick={() => void scanWithCamera()} type="button">Scan QR</button>
            <label className="secondary-button team-file-picker">Upload QR image<input accept="image/*" onChange={(event) => { const file = event.target.files?.[0]; if (file) void scanUploadedQr(file); event.currentTarget.value = ""; }} type="file" /></label>
          </div>
          {cameraActive && <div className="team-camera"><video autoPlay muted playsInline ref={videoRef} /><button className="secondary-button" onClick={stopCamera} type="button">Stop camera</button></div>}
        </form>
      </section>
    );
  }

  const messages = team.messages ?? [];
  const members = team.members ?? [];
  const messageName = (userId: string) => members.find((member) => member.userId === userId)?.name ?? "Workspace member";

  return (
    <section className="team-workspace">
      <div className="team-heading">
        <div>
          <div className="date-eyebrow">{role === "manager" ? "WORKSPACE TEAM" : "YOUR WORKSPACE"}</div>
          <h1>{role === "manager" ? "Manage Accountants" : team.workspace?.name ?? "Workspace"}</h1>
          <p className="page-subtitle">{role === "manager" ? "Invite accountants and keep your team’s messages and files together." : "Your shared workspace with its manager and accountants."}</p>
        </div>
        <div className="team-heading-actions">
          {role === "accountant" && (
            <button className="secondary-button" onClick={() => setJoinAnotherOpen((open) => !open)} type="button">
              {joinAnotherOpen ? "Close invitation" : "Join another workspace"}
            </button>
          )}
          <span className="team-member-count">{members.length} {members.length === 1 ? "member" : "members"}</span>
        </div>
      </div>

      {error && <p className="team-error" role="alert">{error}</p>}
      {joinNotice && <p className="team-success" role="status">{joinNotice}</p>}

      <div className="team-grid">
        {role === "accountant" && joinAnotherOpen && (
          <section className="team-card team-join-card">
            <div className="team-card-heading"><div><h2>Join another workspace</h2><p>Use an invitation from another manager to add another authorized workspace.</p></div></div>
            <form onSubmit={(event) => { event.preventDefault(); void joinWorkspace(); }}>
              <label>Invitation code
                <input autoComplete="off" onChange={(event) => setJoinCode(event.target.value)} placeholder="Enter code from your manager" value={joinCode} />
              </label>
              <div className="team-action-row">
                <button className="primary-button" disabled={working || !joinCode.trim()} type="submit">{working ? "Joining…" : "Join workspace"}</button>
                <button className="secondary-button" disabled={working || cameraActive} onClick={() => void scanWithCamera()} type="button">Scan QR</button>
                <label className="secondary-button team-file-picker">Upload QR image<input accept="image/*" onChange={(event) => { const file = event.target.files?.[0]; if (file) void scanUploadedQr(file); event.currentTarget.value = ""; }} type="file" /></label>
              </div>
              {cameraActive && <div className="team-camera"><video autoPlay muted playsInline ref={videoRef} /><button className="secondary-button" onClick={stopCamera} type="button">Stop camera</button></div>}
            </form>
          </section>
        )}

        {role === "manager" && (
          <section className="team-card team-invitation-card">
            <div className="team-card-heading"><div><h2>Accountant invitations</h2><p>Codes expire after 7 days and allow up to 10 accountants to join.</p></div><button className="primary-button" disabled={working} onClick={() => void createInvitation()} type="button">{working ? "Working…" : "Generate invitation"}</button></div>
            {invitationCode && (
              <div className="team-new-invitation">
                {invitationQr && <Image alt="QR code for the accountant invitation" height={160} src={invitationQr} unoptimized width={160} />}
                <div className="team-invitation-code"><strong>{invitationCode}</strong><button className="secondary-button" onClick={() => void copyInvitationCode()} type="button">Copy code</button></div>
                {invitationQr && <a className="secondary-button" download="accountant-invitation.png" href={invitationQr}>Download QR</a>}
                <p>Share the QR code or invitation code only with the accountant you want to add.</p>
              </div>
            )}
            <div className="team-invitation-list">
              {activeInvitations.map((invitation) => (
                <div className="team-invitation-row" key={invitation.id}>
                  <span><strong>{invitation.uses_count}/{invitation.max_uses} joined</strong><small>Expires {formatTime(invitation.expires_at)}</small></span>
                  <button className="team-text-button" disabled={working} onClick={() => void revokeInvitation(invitation.id)} type="button">Revoke</button>
                </div>
              ))}
              {activeInvitations.length === 0 && <p className="team-muted">No active invitations.</p>}
            </div>
          </section>
        )}

        {role === "manager" && (
          <section className="team-card">
            <div className="team-card-heading"><div><h2>Accountants</h2><p>People who can access this workspace.</p></div></div>
            <div className="team-member-list">
              {members.filter((member) => member.role === "accountant").map((member) => (
                <div className="team-member-row" key={member.userId}>
                  <span className="team-member-avatar">{member.name.slice(0, 1).toUpperCase()}</span>
                  <span><strong>{member.name}</strong><small>Accountant{member.joinedAt ? ` · Joined ${formatTime(member.joinedAt)}` : ""}</small></span>
                </div>
              ))}
              {members.filter((member) => member.role === "accountant").length === 0 && <p className="team-muted">Accountants who accept an invitation will appear here.</p>}
            </div>
          </section>
        )}

        <section className="team-card team-messages-card">
          <div className="team-card-heading"><div><h2>Workspace messages</h2><p>One shared conversation for your team. {unreadNotifications > 0 ? `${unreadNotifications} unread notification(s).` : ""}</p></div></div>
          <div aria-live="polite" className="team-message-list">
            {messages.map((message) => {
              const isOwnMessage = message.sender_id === currentUserId;
              const readBy = message.read_by.filter((name) => name !== message.sender_name);
              return (
                <article className={`team-message${isOwnMessage ? " own" : ""}`} id={`team-message-${message.id}`} key={message.id}>
                  <div className="team-message-meta"><strong>{message.sender_name}</strong><time dateTime={message.created_at}>{formatTime(message.created_at)}</time></div>
                  <p>{message.content}</p>
                  {isOwnMessage && <small className="team-read-status">{readBy.length ? `Read by ${readBy.join(", ")}` : "Unread"}</small>}
                </article>
              );
            })}
            {messages.length === 0 && <p className="team-muted">No team messages yet. Send the first message.</p>}
          </div>
          <form className="team-compose" onSubmit={(event) => void sendMessage(event)}>
            <textarea maxLength={4000} onChange={(event) => setMessageDraft(event.target.value)} placeholder="Write a message to your team…" value={messageDraft} />
            <button className="primary-button" disabled={working || !messageDraft.trim()} type="submit">Send message</button>
          </form>
        </section>

        {role === "manager" && (
          <section className="team-card">
            <div className="team-card-heading"><div><h2>Send a nudge</h2><p>Send an immediate notification to every accountant in this workspace.</p></div></div>
            <form className="team-nudge-form" onSubmit={(event) => void sendNudge(event)}>
              <textarea maxLength={500} onChange={(event) => setNudgeDraft(event.target.value)} placeholder="Add a short message…" value={nudgeDraft} />
              <button className="secondary-button" disabled={working || !nudgeDraft.trim()} type="submit">Send nudge</button>
            </form>
            {nudgeNotice && <p className="team-success" role="status">{nudgeNotice}</p>}
          </section>
        )}

        <section className="team-card team-files-card">
          <div className="team-card-heading"><div><h2>Shared workspace files</h2><p>Private files available only to this workspace.</p></div>
            <label className={`secondary-button team-file-picker${uploadProgress !== null ? " disabled" : ""}`}>Upload file<input accept={Array.from(allowedTypes).join(",")} disabled={uploadProgress !== null} onChange={(event) => { const file = event.target.files?.[0]; if (file) uploadFile(file); event.currentTarget.value = ""; }} type="file" /></label>
          </div>
          {uploadProgress !== null && <div aria-label={`Upload progress: ${uploadProgress}%`} aria-valuemax={100} aria-valuemin={0} aria-valuenow={uploadProgress} className="team-progress" role="progressbar"><span style={{ width: `${uploadProgress}%` }} /></div>}
          <div className="team-file-list">
            {files.map((file) => (
              <div className="team-file-row" id={`team-file-${file.id}`} key={file.id}>
                <span className="team-file-icon" aria-hidden="true">▤</span>
                <span><strong>{file.file_name}</strong><small>{messageName(file.uploaded_by)} · {formatFileSize(Number(file.size_bytes))} · {formatTime(file.created_at)}</small></span>
                {file.signed_url && <a className="team-text-button" href={file.signed_url} rel="noreferrer" target="_blank">Download</a>}
              </div>
            ))}
            {files.length === 0 && <p className="team-muted">No shared workspace files yet.</p>}
          </div>
        </section>

        <section className="team-card">
          <div className="team-card-heading"><div><h2>Notifications</h2><p>Messages, nudges, and file updates for this account.</p></div></div>
          <div className="team-notification-list">
            {notifications.map((notification) => (
              <button className={`team-notification${notification.is_read ? "" : " unread"}`} key={notification.id} onClick={() => void markNotificationRead(notification)} type="button">
                <strong>{notification.title}</strong><span>{notification.message}</span><time dateTime={notification.created_at}>{formatTime(notification.created_at)}</time>
              </button>
            ))}
            {notifications.length === 0 && <p className="team-muted">No workspace notifications.</p>}
          </div>
        </section>
      </div>
    </section>
  );
}
