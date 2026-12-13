"use client";

import Link from "next/link";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import AccountantDocumentsView, {
  type ConnectedAccountantDocument,
  type ConnectedClientDocument,
  type ConnectedClientRequest,
} from "@/components/AccountantDocumentsView";
import AccountantMessagesView, { type AccountantConversationMessage } from "@/components/AccountantMessagesView";
import AccountantSettingsView from "@/components/AccountantSettingsView";
import WorkspaceAccessPanel from "@/components/WorkspaceAccessPanel";
import WorkspaceTeam, {
  type AccountantView,
  type AccountantWorkspaceChrome,
  type TeamNotification,
} from "@/components/WorkspaceTeam";
import { defaultDocumentTypes, parseDocumentTypeOptions } from "@/lib/document-types";
import {
  getServerManagedAccessToken,
  getSupabaseClient,
  restoreServerManagedSession,
} from "@/lib/supabase";
import { saveLocalePreference, useLocale } from "@/lib/locale";
import type { Locale } from "@/lib/locale";

type PageState = "loading" | "workspace" | "switcher" | "error";
type WorkspaceOption = {
  managerId: string;
  name: string;
  role: "manager" | "accountant";
  plan: "starter" | "pro" | null;
  hasTeamAccess: boolean;
};

function LanguagePicker({ locale, onChange }: { locale: Locale; onChange: (locale: Locale) => void }) {
  return (
    <label className="language-picker">
      <span aria-hidden="true" className="language-globe">
        <svg fill="none" height="16" stroke="currentColor" strokeWidth="1.7" viewBox="0 0 24 24" width="16">
          <circle cx="12" cy="12" r="9" />
          <path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18" />
        </svg>
      </span>
      <select aria-label="Language / Langue / اللغة" onChange={(event) => onChange(event.target.value as Locale)} value={locale}>
        <option value="en">EN</option>
        <option value="fr">FR</option>
        <option value="ar">عربي</option>
      </select>
    </label>
  );
}

function AccountantSectionIcon({ section }: { section: AccountantView }) {
  return (
    <svg aria-hidden="true" fill="none" height="18" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="18">
      {section === "messages" ? (
        <path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8z" />
      ) : section === "documents" ? (
        <>
          <path d="M8 3h8l5 5v10a2 2 0 0 1-2 2h-1" />
          <path d="M16 3v5h5M4 7h8l4 4v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Z" />
          <path d="M12 7v4h4M5 15h6m-6 3h6" />
        </>
      ) : (
        <>
          <circle cx="12" cy="12" r="3" />
          <path d="m19.4 15 .1.1a1.7 1.7 0 1 1-2.4 2.4l-.1-.1a1.7 1.7 0 0 0-2.9 1.2v.3a1.7 1.7 0 1 1-3.4 0v-.2a1.7 1.7 0 0 0-2.9-1.2l-.1.1a1.7 1.7 0 1 1-2.4-2.4l.1-.1A1.7 1.7 0 0 0 4.2 12H4a1.7 1.7 0 1 1 0-3.4h.2a1.7 1.7 0 0 0 1.2-2.9l-.1-.1a1.7 1.7 0 1 1 2.4-2.4l.1.1a1.7 1.7 0 0 0 2.9-1.2V2a1.7 1.7 0 1 1 3.4 0v.2a1.7 1.7 0 0 0 2.9 1.2l.1-.1a1.7 1.7 0 1 1 2.4 2.4l-.1.1a1.7 1.7 0 0 0 1.2 2.9h.2a1.7 1.7 0 1 1 0 3.4h-.2a1.7 1.7 0 0 0-1.2 2.9Z" />
        </>
      )}
    </svg>
  );
}

function formatRelativeBellTime(value: string) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "";
  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (elapsedSeconds < 60) return "just now";
  if (elapsedSeconds < 3600) return `${Math.floor(elapsedSeconds / 60)}m ago`;
  if (elapsedSeconds < 86400) return `${Math.floor(elapsedSeconds / 3600)}h ago`;
  return `${Math.floor(elapsedSeconds / 86400)}d ago`;
}

function AccountantWorkspaceFrame({
  accountEmail,
  chrome,
  children,
  locale,
  onLocaleChange,
  onSectionChange,
  onFocusNotificationTarget,
  section,
}: {
  accountEmail: string;
  chrome: AccountantWorkspaceChrome | null;
  children: ReactNode;
  locale: Locale;
  onLocaleChange: (locale: Locale) => void;
  onSectionChange: (section: AccountantView) => void;
  onFocusNotificationTarget?: (notification: TeamNotification) => void;
  section: AccountantView;
}) {
  const [showNotifications, setShowNotifications] = useState(false);
  const [showWorkspaceAccessModal, setShowWorkspaceAccessModal] = useState(false);
  const [bellAnimationVersion, setBellAnimationVersion] = useState(0);
  const notificationRef = useRef<HTMLDivElement>(null);

  const notifications = chrome?.notifications ?? [];
  const unreadCount = notifications.filter((item) => !item.is_read).length;
  const prevUnreadRef = useRef(unreadCount);
  useEffect(() => {
    if (unreadCount > prevUnreadRef.current) {
      setBellAnimationVersion((version) => version + 1);
    }
    prevUnreadRef.current = unreadCount;
  }, [unreadCount]);

  useEffect(() => {
    if (!showNotifications) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !notificationRef.current?.contains(event.target)) {
        setShowNotifications(false);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setShowNotifications(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [showNotifications]);

  useEffect(() => {
    if (!showWorkspaceAccessModal) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setShowWorkspaceAccessModal(false);
    };
    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, [showWorkspaceAccessModal]);

  const accountName = chrome?.userProfile.fullName?.trim() || accountEmail.split("@")[0] || "Accountant";
  const initials = accountName.trim().split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase() || "A";
  const publicWorkspaceId = chrome?.publicWorkspaceId || "WS-00001";
  const sectionName = section[0].toUpperCase() + section.slice(1);
  const sections: AccountantView[] = ["messages", "documents", "settings"];

  return (
    <div className="app-shell accountant-workspace-shell" dir={locale === "ar" ? "rtl" : "ltr"} lang={locale}>
      <aside className="sidebar">
        <Link aria-label="CountaDocs home" className="brand" href="/?role=accountant">
          <span className="brand-mark"><Image alt="" height={1315} priority src="/countadocs-mark.png" unoptimized width={1600} /></span>
          <span>Counta<strong>Docs</strong></span>
        </Link>
        <div className="workspace-label">WORKSPACE</div>
        <nav aria-label="Accountant workspace sections" className="side-nav">
          {sections.slice(0, 2).map((item) => (
            <button aria-current={section === item ? "page" : undefined} className={`nav-item${section === item ? " active" : ""}`} key={item} onClick={() => onSectionChange(item)} type="button">
              <AccountantSectionIcon section={item} /><span>{item[0].toUpperCase() + item.slice(1)}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <nav aria-label="Account settings" className="side-nav sidebar-utility">
            <button aria-current={section === "settings" ? "page" : undefined} className={`nav-item${section === "settings" ? " active" : ""}`} onClick={() => onSectionChange("settings")} type="button">
              <AccountantSectionIcon section="settings" /><span>Settings</span>
            </button>
          </nav>
          <div className="sidebar-profile">
            <span className="avatar avatar-dark">{initials}</span>
            <div className="profile-copy"><strong>{accountName}</strong><span>Accountant</span></div>
          </div>
        </div>
      </aside>
      <main className="main-area">
        <header className="topbar">
          <div className="breadcrumbs">
            <span>Workspace</span>
            <span style={{ background: "rgba(255,255,255,0.2)", padding: "1px 7px", borderRadius: "4px", fontSize: "11px", fontWeight: 700, letterSpacing: "0.5px" }}>
              {publicWorkspaceId}
            </span>
            <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeWidth="1.8" viewBox="0 0 24 24" width="14"><path d="m9 18 6-6-6-6" /></svg>
            <strong>{sectionName}</strong>
          </div>
          <div className="topbar-actions">
            <LanguagePicker locale={locale} onChange={onLocaleChange} />
            <div className="notification-wrap" ref={notificationRef}>
              <button
                aria-expanded={showNotifications}
                aria-haspopup="true"
                aria-label={unreadCount > 0 ? `Notifications: ${unreadCount}` : "Notifications"}
                className="icon-button notification-button"
                onClick={() => setShowNotifications((open) => !open)}
                type="button"
              >
                <span aria-hidden="true" className="notification-icon">
                  <Image
                    alt=""
                    aria-hidden="true"
                    className={`notification-bell${bellAnimationVersion > 0 ? " notification-bell-ring" : ""}`}
                    height={22}
                    key={bellAnimationVersion}
                    src={unreadCount > 0 ? "/bell-active.png" : "/bell-idle.png"}
                    style={{ width: 22, height: 22, objectFit: "contain", flexShrink: 0 }}
                    unoptimized
                    width={22}
                  />
                  {unreadCount > 0 && <span aria-hidden="true" className="notification-dot" />}
                </span>
              </button>
              {showNotifications && (
                <div className="notification-popover">
                  <div
                    className="notification-popover-header"
                    style={{ background: "#EAF6F0", borderBottom: "1px solid #D1E7DA" }}
                  >
                    <strong style={{ color: "#163826" }}>Notifications</strong>
                    {notifications.length > 0 && (
                      <button
                        disabled={unreadCount === 0}
                        onClick={() => {
                          if (chrome?.onMarkNotificationsRead) void chrome.onMarkNotificationsRead();
                        }}
                        type="button"
                      >
                        Mark all as read
                      </button>
                    )}
                  </div>
                  {notifications.length > 0 ? (
                    <div className="notification-list">
                      {notifications.map((notification) => (
                        <button
                          className={`notification-item${notification.is_read ? "" : " unread"}`}
                          key={notification.id}
                          onClick={() => {
                            if (chrome?.onMarkNotificationsRead && !notification.is_read) {
                              void chrome.onMarkNotificationsRead(notification.id);
                            }
                            if (notification.related_file_id) {
                              onSectionChange("documents");
                            } else {
                              onSectionChange("messages");
                            }
                            onFocusNotificationTarget?.(notification);
                            setShowNotifications(false);
                          }}
                          type="button"
                        >
                          <span className="notification-item-copy">
                            <strong>{notification.title}</strong>
                            <span>{notification.message}</span>
                          </span>
                          <time dateTime={notification.created_at}>{formatRelativeBellTime(notification.created_at)}</time>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="notification-empty">
                      <strong>You are all caught up!</strong>
                      <span>Workspace notifications will show here.</span>
                    </div>
                  )}
                </div>
              )}
            </div>
            <button
              className="connect-clients-button"
              onClick={() => setShowWorkspaceAccessModal(true)}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "10px",
                background: "#FFFFFF",
                color: "#166534",
                border: "none",
                borderRadius: "9999px",
                padding: "7px 16px",
                fontSize: "13.5px",
                fontWeight: 700,
                cursor: "pointer",
                boxShadow: "0 1px 3px rgba(0,0,0,0.12)",
                whiteSpace: "nowrap",
                flexShrink: 0,
              }}
              type="button"
            >
              <svg aria-hidden="true" fill="none" height="18" stroke="#166534" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.2" viewBox="0 0 24 24" width="18">
                <rect height="7" rx="1" width="7" x="3" y="3" />
                <rect height="7" rx="1" width="7" x="14" y="3" />
                <rect height="7" rx="1" width="7" x="3" y="14" />
                <path d="M14 14h3v3h-3z" />
                <path d="M17 17h4v4h-4z" />
                <path d="M14 20h3" />
                <path d="M20 14v3" />
              </svg>
              <span style={{ width: "1px", height: "16px", background: "#166534", opacity: 0.35 }} />
              <span>Workspace Access</span>
            </button>
            <button aria-label="Open account settings" className="top-profile" onClick={() => onSectionChange("settings")} type="button">
              <span className="avatar avatar-photo">{initials}</span><span className="top-profile-name">{accountName}</span><span className="down-chevron">⌄</span>
            </button>
          </div>
        </header>
        <div className="page-content">
          {children}
        </div>
      </main>

      {showWorkspaceAccessModal && (
        <div
          className="modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setShowWorkspaceAccessModal(false);
          }}
        >
          <section
            aria-labelledby="workspace-access-modal-title"
            aria-modal="true"
            role="dialog"
            style={{
              background: "#FFFFFF",
              borderRadius: "16px",
              padding: "24px 28px",
              maxWidth: "460px",
              width: "92%",
              boxShadow: "0 20px 40px rgba(0,0,0,0.2)",
              textAlign: "center",
              position: "relative",
            }}
          >
            <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", marginBottom: "16px", gap: "16px" }}>
              <div style={{ textAlign: "left", flex: 1 }}>
                <h2 id="workspace-access-modal-title" style={{ margin: "0 0 6px", fontSize: "19px", fontWeight: 700, color: "#163826" }}>
                  Workspace Access
                </h2>
                <div style={{ margin: "0 0 4px" }}>
                  <span style={{ display: "inline-block", background: "#F2F8F4", border: "1px solid #1E6543", color: "#166534", padding: "1px 7px", borderRadius: "4px", fontSize: "11px", fontWeight: 700 }}>
                    Workspace: {publicWorkspaceId}
                  </span>
                </div>
              </div>
              <button
                aria-label="Close dialog"
                className="icon-button"
                onClick={() => setShowWorkspaceAccessModal(false)}
                style={{ flexShrink: 0, color: "#6B7280" }}
                type="button"
              >
                <svg aria-hidden="true" fill="none" height="18" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="18">
                  <path d="m18 6-12 12M6 6l12 12" />
                </svg>
              </button>
            </div>

            <div style={{ padding: "4px 0" }}>
              <WorkspaceAccessPanel
                accessCode={chrome?.accessCode || ""}
                publicWorkspaceId={publicWorkspaceId}
                qrCode={chrome?.qrCode || ""}
                qrSize={170}
              />
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

function AccountantDeveloperPreview({
  accessToken,
  accountEmail,
  section,
  workspaceId,
  signingOut,
  onSignOut,
  onWorkspaceChromeChange,
}: {
  accessToken: string;
  accountEmail: string;
  section: AccountantView;
  workspaceId: string | null;
  signingOut: boolean;
  onSignOut: () => void;
  onWorkspaceChromeChange: (chrome: AccountantWorkspaceChrome) => void;
}) {
  const [documentType, setDocumentType] = useState("invoices");
  const [documentTypes, setDocumentTypes] = useState(defaultDocumentTypes);
  const [clientRequests, setClientRequests] = useState<ConnectedClientRequest[]>([]);
  const [clientDocuments, setClientDocuments] = useState<ConnectedClientDocument[]>([]);
  const [accountantDocuments, setAccountantDocuments] = useState<ConnectedAccountantDocument[]>([]);
  const [documentsLoading, setDocumentsLoading] = useState(true);
  const [documentError, setDocumentError] = useState("");
  const [publicWorkspaceId, setPublicWorkspaceId] = useState("WS-00001");
  const [workspaceName, setWorkspaceName] = useState("Accounting workspace");
  const [accessCode, setAccessCode] = useState("");
  const [qrCode, setQrCode] = useState("");
  const [userProfile, setUserProfile] = useState({
    fullName: accountEmail.split("@")[0] || "Accountant",
    email: accountEmail,
    recoveryPhone: "",
  });
  const [notifications, setNotifications] = useState<TeamNotification[]>([]);
  const [messages, setMessages] = useState<AccountantConversationMessage[]>([]);
  const [messageDraft, setMessageDraft] = useState("");

  const loadConnectedPreviewData = useCallback(async () => {
    if (!accessToken || !workspaceId) {
      setDocumentsLoading(false);
      return;
    }
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      "x-workspace-id": workspaceId,
    };
    const [requestsResult, typesResult] = await Promise.all([
      fetch(`/api/accountant/requests?workspaceId=${encodeURIComponent(workspaceId)}`, {
        cache: "no-store",
        headers,
      }).then(async (res) => ({ ok: res.ok, body: await res.json() })),
      fetch(`/api/workspace/document-types?workspaceId=${encodeURIComponent(workspaceId)}`, {
        cache: "no-store",
        headers,
      }).then(async (res) => ({ ok: res.ok, body: await res.json() })),
    ]);

    if (requestsResult.ok && requestsResult.body?.data) {
      const data = requestsResult.body.data as {
        clientRequests?: ConnectedClientRequest[];
        clientDocuments?: ConnectedClientDocument[];
        accountantDocuments?: ConnectedAccountantDocument[];
        workspaceAccess?: { accessCode?: string; qrCode?: string; publicWorkspaceId?: string } | null;
        workspaceName?: string;
        userProfile?: { fullName: string; email: string; recoveryPhone: string };
      };
      setClientRequests(data.clientRequests ?? []);
      setClientDocuments(data.clientDocuments ?? []);
      setAccountantDocuments(data.accountantDocuments ?? []);
      if (data.workspaceAccess?.publicWorkspaceId) setPublicWorkspaceId(data.workspaceAccess.publicWorkspaceId);
      if (data.workspaceAccess?.accessCode) setAccessCode(data.workspaceAccess.accessCode);
      if (data.workspaceAccess?.qrCode) setQrCode(data.workspaceAccess.qrCode);
      if (data.workspaceName) setWorkspaceName(data.workspaceName);
      if (data.userProfile) setUserProfile(data.userProfile);
    }

    if (typesResult.ok && Array.isArray(typesResult.body?.data)) {
      const parsedTypes = parseDocumentTypeOptions(typesResult.body.data);
      if (parsedTypes && parsedTypes.length > 0) {
        setDocumentTypes(parsedTypes);
        setDocumentType((current) => parsedTypes.some((type) => type.value === current)
          ? current
          : parsedTypes[0].value);
      }
    }

    const teamRes = await fetch(`/api/team?workspaceId=${encodeURIComponent(workspaceId)}`, {
      cache: "no-store",
      headers,
    });
    if (teamRes.ok) {
      const teamJson = await teamRes.json() as {
        data?: { messages?: AccountantConversationMessage[] };
      };
      if (Array.isArray(teamJson.data?.messages)) {
        setMessages(teamJson.data.messages);
      }
      const notifRes = await fetch(`/api/team/notifications?workspaceId=${encodeURIComponent(workspaceId)}`, {
        cache: "no-store",
        headers,
      });
      if (notifRes.ok) {
        const notifJson = await notifRes.json() as { data?: TeamNotification[] };
        if (Array.isArray(notifJson.data)) setNotifications(notifJson.data);
      }
    }
  }, [accessToken, workspaceId]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      void loadConnectedPreviewData()
        .catch((loadError: unknown) => {
          if (active) {
            setDocumentError(loadError instanceof Error ? loadError.message : "Could not load workspace data.");
          }
        })
        .finally(() => {
          if (active) setDocumentsLoading(false);
        });
    });
    return () => {
      active = false;
    };
  }, [loadConnectedPreviewData]);

  useEffect(() => {
    if (!workspaceId || !accessToken) return;
    const supabase = getSupabaseClient();
    if (!supabase) return;
    supabase.realtime.setAuth(accessToken);
    const channel = supabase
      .channel(`accountant-preview:${workspaceId}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "clients", filter: `manager_id=eq.${workspaceId}` }, () => {
        void loadConnectedPreviewData();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "workspace_document_types", filter: `manager_id=eq.${workspaceId}` }, () => {
        void loadConnectedPreviewData();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "client_documents" }, () => {
        void loadConnectedPreviewData();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "accountant_private_documents" }, () => {
        void loadConnectedPreviewData();
      })
      .subscribe();
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [accessToken, loadConnectedPreviewData, workspaceId]);

  useEffect(() => {
    if (!workspaceId || !accessToken) return;
    const interval = window.setInterval(() => {
      void loadConnectedPreviewData().catch(() => {});
    }, 5000);
    return () => window.clearInterval(interval);
  }, [accessToken, loadConnectedPreviewData, workspaceId]);

  const markNotificationsRead = useCallback(async (id?: string) => {
    if (!accessToken || !workspaceId) return;
    const res = await fetch("/api/team/notifications", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        "x-workspace-id": workspaceId,
      },
      body: JSON.stringify(id ? { id } : {}),
    });
    if (res.ok) {
      setNotifications((current) => current.map((item) => (!id || item.id === id) ? { ...item, is_read: true } : item));
    }
  }, [accessToken, workspaceId]);

  useEffect(() => {
    onWorkspaceChromeChange({
      publicWorkspaceId,
      workspaceName,
      accessCode,
      qrCode,
      userProfile,
      notifications,
      onMarkNotificationsRead: markNotificationsRead,
    });
  }, [accessCode, markNotificationsRead, notifications, onWorkspaceChromeChange, publicWorkspaceId, qrCode, userProfile, workspaceName]);

  async function handleUploadFile(file: File, type: string, clientId: string | null) {
    if (!accessToken || !workspaceId) {
      const localDocument: ConnectedAccountantDocument = {
        id: `preview-document-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        document_type: type,
        file_name: file.name,
        mime_type: file.type,
        size_bytes: file.size,
        created_at: new Date().toISOString(),
        client_id: clientId,
        signed_url: URL.createObjectURL(file),
      };
      setAccountantDocuments((current) => [localDocument, ...current]);
      return;
    }
    const formData = new FormData();
    formData.set("file", file);
    formData.set("document_type", type);
    if (clientId) formData.set("client_id", clientId);
    const response = await fetch(`/api/accountant/documents?workspaceId=${encodeURIComponent(workspaceId)}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "x-workspace-id": workspaceId,
      },
      body: formData,
    });
    const result = await response.json() as { data?: ConnectedAccountantDocument; error?: string };
    if (!response.ok || !result.data) {
      throw new Error(result.error || `Could not upload ${file.name}.`);
    }
    await loadConnectedPreviewData();
  }

  async function handleDeleteDocument(id: string) {
    if (!accessToken || !workspaceId) {
      setAccountantDocuments((current) => {
        const removed = current.find((document) => document.id === id);
        if (removed?.signed_url?.startsWith("blob:")) URL.revokeObjectURL(removed.signed_url);
        return current.filter((document) => document.id !== id);
      });
      return;
    }
    const response = await fetch(`/api/accountant/documents?workspaceId=${encodeURIComponent(workspaceId)}`, {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        "x-workspace-id": workspaceId,
      },
      body: JSON.stringify({ id }),
    });
    const result = await response.json() as { error?: string };
    if (!response.ok) throw new Error(result.error || "Could not remove this document.");
    setAccountantDocuments((current) => current.filter((item) => item.id !== id));
  }

  async function handleSaveProfile(values: { fullName: string; recoveryPhone: string }) {
    const response = await fetch("/api/accountant/profile", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(values),
    });
    const result = await response.json() as { data?: { fullName: string; recoveryPhone: string }; error?: string };
    if (!response.ok || !result.data) {
      throw new Error(result.error || "Could not save your settings.");
    }
    setUserProfile((current) => ({
      ...current,
      fullName: result.data!.fullName,
      recoveryPhone: result.data!.recoveryPhone,
    }));
  }

  return (
    <>
      {section === "settings" ? (
        <div className="page-title-row">
          <div>
            <div className="date-eyebrow">WORKSPACE PREFERENCES</div>
            <h1>Settings</h1>
            <p className="page-subtitle">Manage your CountaDocs workspace and profile.</p>
          </div>
        </div>
      ) : section === "messages" ? (
        <div className="page-title-row messages-page-title-row">
          <div>
            <div className="date-eyebrow">YOUR WORKSPACE</div>
            <h1>Messages</h1>
            <p className="page-subtitle">Keep client conversations and document coordination together.</p>
          </div>
        </div>
      ) : null}

      {documentError && <p className="team-error" role="alert">{documentError}</p>}

      {section === "messages" && (
        <AccountantMessagesView
          currentUserId="preview-accountant"
          managerName="Manager"
          messages={messages}
          messageDraft={messageDraft}
          onMessageDraftChange={setMessageDraft}
          onSend={(event) => {
            event.preventDefault();
            const content = messageDraft.trim();
            if (!content) return;
            setMessages((current) => [...current, {
              id: `preview-message-${Date.now()}`,
              sender_id: "preview-accountant",
              sender_name: userProfile.fullName || "You",
              content,
              created_at: new Date().toISOString(),
              read_by: [],
              read_by_ids: [],
            }]);
            setMessageDraft("");
          }}
          sending={false}
          workspaceName={workspaceName}
        />
      )}

      {section === "documents" && (
        <AccountantDocumentsView
          accountantDocuments={accountantDocuments}
          clientDocuments={clientDocuments}
          clientRequests={clientRequests}
          documentTypes={documentTypes}
          loading={documentsLoading}
          onDeleteAccountantDocument={handleDeleteDocument}
          onSelectDocumentType={setDocumentType}
          onUploadFile={handleUploadFile}
          selectedDocumentType={documentType}
        />
      )}

      {section === "settings" && (
        <AccountantSettingsView
          accessCode={accessCode}
          accessLoading={documentsLoading}
          email={userProfile.email || accountEmail}
          fullName={userProfile.fullName}
          onSaveProfile={handleSaveProfile}
          onSignOut={onSignOut}
          publicWorkspaceId={publicWorkspaceId}
          qrCode={qrCode}
          recoveryPhone={userProfile.recoveryPhone}
          signingOut={signingOut}
          workspaceName={workspaceName}
        />
      )}
    </>
  );
}

export default function AccountantPage() {
  const router = useRouter();
  const [pageState, setPageState] = useState<PageState>("loading");
  const locale = useLocale();
  const [accessToken, setAccessToken] = useState("");
  const [accountEmail, setAccountEmail] = useState("");
  const [invite] = useState(() =>
    typeof window === "undefined" ? "" : new URLSearchParams(window.location.search).get("invite") ?? ""
  );
  const [focusMessageId, setFocusMessageId] = useState(() =>
    typeof window === "undefined" ? "" : new URLSearchParams(window.location.search).get("messageId") ?? ""
  );
  const [focusFileId, setFocusFileId] = useState(() =>
    typeof window === "undefined" ? "" : new URLSearchParams(window.location.search).get("fileId") ?? ""
  );
  const handleFocusNotificationTarget = useCallback((notification: TeamNotification) => {
    setFocusMessageId(notification.related_message_id ?? "");
    setFocusFileId(notification.related_file_id ?? "");
  }, []);
  const [workspaces, setWorkspaces] = useState<WorkspaceOption[]>([]);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [workspaceRole, setWorkspaceRole] = useState<"manager" | "accountant">("accountant");
  const [joinOnly, setJoinOnly] = useState(false);
  const [developerPreview, setDeveloperPreview] = useState(false);
  const [accountantView, setAccountantView] = useState<AccountantView>(() => {
    if (typeof window === "undefined") return "messages";
    const fromUrl = new URLSearchParams(window.location.search).get("view");
    if (fromUrl === "documents" || fromUrl === "settings" || fromUrl === "messages") return fromUrl;
    const fromStorage = window.sessionStorage.getItem("accountant-workspace-view")
      || window.localStorage.getItem("accountant-workspace-view");
    return fromStorage === "documents" || fromStorage === "settings" || fromStorage === "messages"
      ? fromStorage
      : "messages";
  });
  const [restrictedWorkspace, setRestrictedWorkspace] = useState<WorkspaceOption | null>(null);
  const [error, setError] = useState("");
  const [signingOut, setSigningOut] = useState(false);
  const [workspaceChrome, setWorkspaceChrome] = useState<AccountantWorkspaceChrome | null>(null);
  const loginUrl = invite
    ? `/?role=accountant&invite=${encodeURIComponent(invite)}`
    : "/?role=accountant";

  useLayoutEffect(() => {
    document.documentElement.removeAttribute("data-app-restore");
  }, []);

  function handleLocaleChange(nextLocale: Locale) {
    saveLocalePreference(nextLocale);
  }

  function handleAccountantViewChange(nextView: AccountantView) {
    setAccountantView(nextView);
    if (typeof window !== "undefined") {
      window.sessionStorage.setItem("accountant-workspace-view", nextView);
      window.localStorage.setItem("accountant-workspace-view", nextView);
      window.sessionStorage.setItem("accountant-workspace-active", "1");
      window.localStorage.setItem("accountant-workspace-active", "1");
      const url = new URL(window.location.href);
      url.searchParams.set("view", nextView);
      url.searchParams.delete("join");
      window.history.replaceState(null, "", `${url.pathname}?${url.searchParams.toString()}`);
    }
  }

  async function handleWorkspaceJoined(managerId: string) {
    const response = await fetch(`/api/auth/manager-access?workspaceId=${encodeURIComponent(managerId)}`, {
      cache: "no-store",
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const result = await response.json() as {
      role?: string;
      workspaces?: WorkspaceOption[];
      error?: string;
    };
    const authorizedWorkspaces = Array.isArray(result.workspaces) ? result.workspaces : [];
    const selectedWorkspace = authorizedWorkspaces.find((workspace) =>
      workspace.managerId === managerId && workspace.role === "accountant"
    );
    if (!response.ok || !selectedWorkspace) {
      throw new Error(result.error || "The Accountant workspace membership was not confirmed.");
    }

    setWorkspaces(authorizedWorkspaces);
    setWorkspaceId(managerId);
    setWorkspaceRole("accountant");
    setJoinOnly(false);
    setRestrictedWorkspace(selectedWorkspace.hasTeamAccess ? null : selectedWorkspace);
    setPageState("workspace");
    window.sessionStorage.setItem("accountant-workspace-id", managerId);
    window.sessionStorage.setItem("accountant-workspace-view", accountantView);
    window.sessionStorage.setItem("accountant-workspace-active", "1");
    window.localStorage.setItem("accountant-workspace-id", managerId);
    window.localStorage.setItem("accountant-workspace-view", accountantView);
    window.localStorage.setItem("accountant-workspace-active", "1");
    const url = new URL(window.location.href);
    url.pathname = "/accountant";
    url.search = "";
    url.searchParams.set("workspaceId", managerId);
    url.searchParams.set("view", accountantView);
    window.history.replaceState(null, "", `${url.pathname}?${url.searchParams.toString()}`);
  }

  async function skipDeveloperVerification() {
    if (process.env.NODE_ENV !== "development") return;
    setError("");
    setJoinOnly(false);
    setRestrictedWorkspace(null);
    setWorkspaceId(null);
    setWorkspaceRole("accountant");
    setAccountantView("messages");
    window.sessionStorage.setItem("accountant-workspace-view", "messages");
    window.localStorage.setItem("accountant-workspace-view", "messages");
    window.history.replaceState(null, "", "/accountant?developer=1&view=messages");
    setDeveloperPreview(true);
    setPageState("workspace");
  }

  useEffect(() => {
    let active = true;

    async function restoreAccountant() {
      const params = new URLSearchParams(window.location.search);
      if (process.env.NODE_ENV === "development") {
        const requestedView = params.get("view");
        const isDeveloperSectionRoute = requestedView === "messages"
          || requestedView === "documents"
          || requestedView === "settings";
        if (params.get("developer") === "1" || isDeveloperSectionRoute) {
        setJoinOnly(false);
        setRestrictedWorkspace(null);
        setWorkspaceId(null);
        setWorkspaceRole("accountant");
        if (requestedView === "messages" || requestedView === "documents" || requestedView === "settings") {
          setAccountantView(requestedView);
          window.sessionStorage.setItem("accountant-workspace-view", requestedView);
        }
        setDeveloperPreview(true);
        setPageState("workspace");
        return;
        }
      }
      const urlWorkspaceId = params.get("workspaceId");
      const storedWorkspaceId = window.sessionStorage.getItem("accountant-workspace-id")
        || window.localStorage.getItem("accountant-workspace-id");
      const activeWorkspaceMarker = window.sessionStorage.getItem("accountant-workspace-active") === "1"
        || window.localStorage.getItem("accountant-workspace-active") === "1";
      const selectedWorkspaceId = urlWorkspaceId || storedWorkspaceId;
      const preservedWorkspace = Boolean(selectedWorkspaceId || activeWorkspaceMarker);
      if (preservedWorkspace) {
        const preservedUrl = new URL(window.location.href);
        preservedUrl.searchParams.delete("join");
        if (selectedWorkspaceId) preservedUrl.searchParams.set("workspaceId", selectedWorkspaceId);
        window.history.replaceState(null, "", `${preservedUrl.pathname}?${preservedUrl.searchParams.toString()}`);
      }
      const joiningInvitation = params.get("join") === "1" && !selectedWorkspaceId;
      const forceSwitcher = params.get("switcher") === "1";
      const hasPendingInvite = params.has("invite");
      if (params.get("join") === "1" && typeof window !== "undefined") {
        window.sessionStorage.setItem("countadocs-accountant-auth-complete", "1");
      }
      setJoinOnly(false);

      const supabase = getSupabaseClient();
      if (!supabase) {
        if (preservedWorkspace) {
          setJoinOnly(false);
          setError("");
          setPageState("error");
          setError("Supabase authentication is not configured.");
        } else {
          setError("Supabase authentication is not configured.");
          setPageState("error");
        }
        return;
      }

      try {
        let restored = await restoreServerManagedSession(supabase);
        if (!restored.authenticated && (joiningInvitation || hasPendingInvite)) {
          for (let attempt = 0; attempt < 4 && !restored.authenticated; attempt += 1) {
            await new Promise((resolve) => window.setTimeout(resolve, 250));
            if (!active) return;
            restored = await restoreServerManagedSession(supabase);
          }
        }
        if (!active) return;
        if (!restored.authenticated) {
          if (joiningInvitation || hasPendingInvite) {
            const inviteParam = hasPendingInvite
              ? `&invite=${encodeURIComponent(invite)}`
              : "&join=1";
            router.replace(`/?role=accountant&mode=login${inviteParam}`);
            return;
          }
          router.replace(loginUrl);
          return;
        }

        const token = await getServerManagedAccessToken(supabase);
        if (!active) return;
        if (!token) {
          if (joiningInvitation || hasPendingInvite) {
            const inviteParam = hasPendingInvite
              ? `&invite=${encodeURIComponent(invite)}`
              : "&join=1";
            router.replace(`/?role=accountant&mode=login${inviteParam}`);
            return;
          }
          router.replace(loginUrl);
          return;
        }
        const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
        if (sessionError) throw sessionError;
        setAccountEmail(sessionData.session?.user.email ?? "");

        const accessUrl = selectedWorkspaceId
          ? `/api/auth/manager-access?workspaceId=${encodeURIComponent(selectedWorkspaceId)}`
          : "/api/auth/manager-access";
        const response = await fetch(accessUrl, {
          cache: "no-store",
          headers: { Authorization: `Bearer ${token}` },
        });
        const result = await response.json() as {
          role?: string;
          workspaces?: WorkspaceOption[];
          error?: string;
        };
        if (!active) return;
        if (!response.ok) {
          if (response.status === 401) {
            if (joiningInvitation || hasPendingInvite) {
              const inviteParam = hasPendingInvite
                ? `&invite=${encodeURIComponent(invite)}`
                : "&join=1";
              router.replace(`/?role=accountant&mode=login${inviteParam}`);
              return;
            }
            router.replace(loginUrl);
            return;
          }
          setError(result.error || "Could not verify access to this workspace.");
          setPageState("error");
          return;
        }

        const authorizedWorkspaces = Array.isArray(result.workspaces) ? result.workspaces : [];
        setWorkspaces(authorizedWorkspaces);
        setAccessToken(token);
        if (authorizedWorkspaces.some((workspace) => workspace.role === "accountant")) {
          window.sessionStorage.setItem("accountant-workspace-active", "1");
        }

        const selectedAccountantWorkspace = authorizedWorkspaces.some((workspace) =>
          workspace.managerId === selectedWorkspaceId && workspace.role === "accountant"
        );
        const requestedView = params.get("view");
        if (requestedView === "documents" || requestedView === "settings" || requestedView === "messages") {
          setAccountantView(requestedView);
          window.sessionStorage.setItem("accountant-workspace-view", requestedView);
          window.localStorage.setItem("accountant-workspace-view", requestedView);
        }
        if (result.role === "manager" && !joiningInvitation && !hasPendingInvite && !selectedAccountantWorkspace) {
          if (preservedWorkspace) {
            setJoinOnly(false);
            setPageState("workspace");
            return;
          }
          router.replace("/");
          return;
        }

        if (!selectedWorkspaceId && !joiningInvitation && !hasPendingInvite && (forceSwitcher || authorizedWorkspaces.length > 1)) {
          setPageState("switcher");
          return;
        }

        const hasExistingAccountantWorkspace = authorizedWorkspaces.some((workspace) => workspace.role === "accountant");
        if (joiningInvitation && !selectedAccountantWorkspace) {
          setJoinOnly(true);
          setWorkspaceId(null);
          setWorkspaceRole("accountant");
          setPageState("workspace");
          window.history.replaceState(null, "", "/accountant?join=1");
          return;
        }
        const shouldShowJoinGate = !selectedAccountantWorkspace
          && !preservedWorkspace
          && !hasExistingAccountantWorkspace
          && hasPendingInvite;
        if (shouldShowJoinGate) {
          setJoinOnly(true);
          setWorkspaceId(null);
          setWorkspaceRole("accountant");
          setPageState("workspace");
          return;
        }

        if (result.role !== "accountant" && !selectedAccountantWorkspace) {
          if (preservedWorkspace) {
            setJoinOnly(false);
            setPageState("workspace");
            return;
          }
          router.replace(loginUrl);
          return;
        }

        const selectedWorkspace = authorizedWorkspaces.find((workspace) =>
          workspace.managerId === selectedWorkspaceId && workspace.role === "accountant"
        ) ?? (selectedWorkspaceId
          ? null
          : authorizedWorkspaces.find((workspace) => workspace.role === "accountant") ?? null);
        setWorkspaceId(selectedWorkspace?.managerId ?? null);
        setWorkspaceRole("accountant");
        setRestrictedWorkspace(selectedWorkspace && !selectedWorkspace.hasTeamAccess ? selectedWorkspace : null);
        if (selectedWorkspace) {
          window.sessionStorage.setItem("accountant-workspace-id", selectedWorkspace.managerId);
          window.localStorage.setItem("accountant-workspace-id", selectedWorkspace.managerId);
          window.localStorage.setItem("accountant-workspace-active", "1");
          const url = new URL(window.location.href);
          url.pathname = "/accountant";
          url.searchParams.set("workspaceId", selectedWorkspace.managerId);
          const storedView = window.sessionStorage.getItem("accountant-workspace-view")
            || window.localStorage.getItem("accountant-workspace-view");
          url.searchParams.set("view", requestedView === "documents" || requestedView === "settings" || requestedView === "messages"
            ? requestedView
            : storedView === "documents" || storedView === "settings" || storedView === "messages"
              ? storedView
              : "messages");
          url.searchParams.delete("join");
          window.history.replaceState(null, "", `${url.pathname}?${url.searchParams.toString()}`);
        }
        setPageState("workspace");
      } catch (restoreError: unknown) {
        if (!active) return;
        setError(restoreError instanceof Error ? restoreError.message : "Could not restore the accountant session.");
        setPageState("error");
      }
    }

    void restoreAccountant();
    return () => {
      active = false;
    };
  }, [invite, loginUrl, router]);

  async function signOut(destination = "/") {
    setSigningOut(true);
    setError("");
    window.sessionStorage.removeItem("accountant-workspace-active");
    window.sessionStorage.removeItem("accountant-workspace-id");
    window.sessionStorage.removeItem("accountant-workspace-view");
    window.localStorage.removeItem("accountant-workspace-active");
    window.localStorage.removeItem("accountant-workspace-id");
    window.localStorage.removeItem("accountant-workspace-view");
    try {
      const response = await fetch("/api/auth/logout", { method: "POST", cache: "no-store" });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error || "Could not securely end the session.");
      const supabase = getSupabaseClient();
      if (supabase) {
        const { error: localSignOutError } = await supabase.auth.signOut({ scope: "local" });
        if (localSignOutError) throw localSignOutError;
      }
      router.push(destination);
    } catch (signOutError: unknown) {
      setError(signOutError instanceof Error ? signOutError.message : "Could not securely end the session.");
    } finally {
      setSigningOut(false);
    }
  }

  if (developerPreview && process.env.NODE_ENV === "development") {
    return (
      <AccountantWorkspaceFrame
        accountEmail={accountEmail}
        chrome={workspaceChrome}
        locale={locale}
        onFocusNotificationTarget={handleFocusNotificationTarget}
        onLocaleChange={handleLocaleChange}
        onSectionChange={handleAccountantViewChange}
        section={accountantView}
      >
        <AccountantDeveloperPreview
          accessToken={accessToken}
          accountEmail={accountEmail}
          onSignOut={() => void signOut()}
          onWorkspaceChromeChange={setWorkspaceChrome}
          section={accountantView}
          signingOut={signingOut}
          workspaceId={workspaces.find((workspace) => workspace.role === "manager")?.managerId ?? null}
        />
      </AccountantWorkspaceFrame>
    );
  }

  if (pageState === "loading") {
    return (
      <div className="auth-shell accountant-verification-shell" dir={locale === "ar" ? "rtl" : "ltr"} lang={locale}>
        <header className="auth-header">
          <Link aria-label="CountaDocs home" className="public-brand" href="/?role=accountant">
            <span className="brand-mark"><Image alt="" height={1315} priority src="/countadocs-mark.png" unoptimized width={1600} /></span>
            <span>Counta<strong>Docs</strong></span>
          </Link>
          <div className="public-actions">
            <LanguagePicker locale={locale} onChange={handleLocaleChange} />
          </div>
        </header>
        <main className="auth-main auth-main-centered accountant-verification-main">
          <div className="auth-panel">
            <div aria-label="Loading your workspace" className="accountant-verification-loading" role="status">
              <span />
            </div>
          </div>
        </main>
        <footer className="public-footer">
          <Link aria-label="CountaDocs home" className="public-brand" href="/?role=accountant">
            <span className="brand-mark"><Image alt="" height={1315} src="/countadocs-mark.png" unoptimized width={1600} /></span>
            <span>Counta<strong>Docs</strong></span>
          </Link>
          <span>Secure document collection for accounting teams.</span>
          <span>© 2026 CountaDocs</span>
        </footer>
      </div>
    );
  }

  if (pageState === "error") {
    return (
      <main className="accountant-gate">
        <section className="accountant-gate-card">
          <Link className="accountant-brand" href="/">Counta<strong>Docs</strong></Link>
          <h1>Could not open your workspace</h1>
          <p className="team-error" role="alert">{error}</p>
          <Link className="secondary-button" href={loginUrl}>Return to sign in</Link>
        </section>
      </main>
    );
  }

  if (pageState === "switcher") {
    return (
      <div className="accountant-app-shell">
        <header className="accountant-topbar">
          <Link className="accountant-brand" href="/">Counta<strong>Docs</strong></Link>
        </header>
        <main className="accountant-main">
          <section className="accountant-gate-card workspace-switcher">
            <h1>Choose a workspace</h1>
            <p>Only workspaces assigned to your authenticated account are shown here.</p>
            <div className="workspace-switcher-list">
              {workspaces.map((workspace) => (
                <a
                  className="workspace-switcher-option"
                  href={workspace.role === "manager"
                    ? "/"
                    : `/accountant?workspaceId=${encodeURIComponent(workspace.managerId)}`}
                  key={`${workspace.managerId}-${workspace.role}`}
                >
                  <span><strong>{workspace.name}</strong><small>{workspace.role === "manager" ? "Manager workspace" : "Accountant membership"}</small></span>
                  <span>{workspace.plan ? `${workspace.plan === "pro" ? "Pro" : "Starter"} plan` : "No active plan"}</span>
                </a>
              ))}
            </div>
            {invite && (
              <a className="secondary-button workspace-switcher-join" href={`/accountant?join=1&invite=${encodeURIComponent(invite)}`}>
                Join another workspace with this invitation
              </a>
            )}
          </section>
        </main>
      </div>
    );
  }

  if (joinOnly) {
    return (
      <div className="auth-shell accountant-verification-shell" dir={locale === "ar" ? "rtl" : "ltr"} lang={locale}>
        <header className="auth-header">
          <Link aria-label="CountaDocs home" className="public-brand" href="/?role=accountant">
            <span className="brand-mark"><Image alt="" height={1315} priority src="/countadocs-mark.png" unoptimized width={1600} /></span>
            <span>Counta<strong>Docs</strong></span>
          </Link>
          <div className="public-actions">
            <LanguagePicker locale={locale} onChange={handleLocaleChange} />
          </div>
        </header>
        <main className="auth-main auth-main-centered accountant-verification-main">
          <div className="auth-panel">
            {error && <p className="team-error" role="alert">{error}</p>}
            <WorkspaceTeam
              accessToken={accessToken}
              accountEmail={accountEmail}
              joinOnly
              onSwitchAccount={() => void signOut("/?role=accountant")}
              onWorkspaceJoined={handleWorkspaceJoined}
              focusFileId={focusFileId}
              focusMessageId={focusMessageId}
              role="accountant"
              workspaceId={null}
            />
            {process.env.NODE_ENV === "development" && (
              <button className="accountant-developer-skip" onClick={() => void skipDeveloperVerification()} type="button">
                Developer: Open full workspace (skip QR/code)
              </button>
            )}
          </div>
        </main>
        <footer className="public-footer">
          <Link aria-label="CountaDocs home" className="public-brand" href="/?role=accountant">
            <span className="brand-mark"><Image alt="" height={1315} src="/countadocs-mark.png" unoptimized width={1600} /></span>
            <span>Counta<strong>Docs</strong></span>
          </Link>
          <span>Secure document collection for accounting teams.</span>
          <span>© 2026 CountaDocs</span>
        </footer>
      </div>
    );
  }

  return (
    <AccountantWorkspaceFrame
      accountEmail={accountEmail}
      chrome={workspaceChrome}
      locale={locale}
      onFocusNotificationTarget={handleFocusNotificationTarget}
      onLocaleChange={handleLocaleChange}
      onSectionChange={handleAccountantViewChange}
      section={accountantView}
    >
      <>
        {error && <p className="team-error" role="alert">{error}</p>}
        {restrictedWorkspace ? (
          <section className="accountant-gate-card">
            <h1>Workspace access is paused</h1>
            <p>{restrictedWorkspace.name} needs an active Pro subscription for team access. Ask the manager to upgrade the workspace plan.</p>
          </section>
        ) : (
          <WorkspaceTeam
            accessToken={accessToken}
            accountEmail={accountEmail}
            joinOnly={joinOnly}
            onSignOut={() => void signOut()}
            onSwitchAccount={() => void signOut("/?role=accountant")}
            onSwitchWorkspace={workspaces.length > 1 && !joinOnly ? () => router.push("/accountant?switcher=1") : undefined}
            onWorkspaceChromeChange={setWorkspaceChrome}
            onWorkspaceJoined={handleWorkspaceJoined}
            focusFileId={focusFileId}
            focusMessageId={focusMessageId}
            accountantView={accountantView}
            onAccountantViewChange={handleAccountantViewChange}
            role={workspaceRole}
            signingOut={signingOut}
            workspaceId={workspaceId}
          />
        )}
      </>
    </AccountantWorkspaceFrame>
  );
}
