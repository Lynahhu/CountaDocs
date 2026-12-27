"use client";

import Link from "next/link";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import WorkspaceTeam, {
  clearAccountantWorkspaceCache,
  type AccountantView,
  type AccountantWorkspaceChrome,
  type TeamNotification,
} from "@/components/WorkspaceTeam";
import WorkspaceNotificationPrompt from "@/components/WorkspaceNotificationPrompt";
import {
  getServerManagedAccessToken,
  getSupabaseClient,
} from "@/lib/supabase";
import { isOverdueWorkspaceNotification } from "@/lib/workspace-notifications";
import { saveLocalePreference, useLocale } from "@/lib/locale";
import type { Locale } from "@/lib/locale";
import { translate } from "@/lib/translations";

type PageState = "loading" | "workspace" | "switcher" | "error";
const accountantAuthHandoffKey = "countadocs-accountant-auth-complete";
const accountantAuthHandoffEvent = "countadocs-accountant-auth-handoff";
type WorkspaceOption = {
  managerId: string;
  name: string;
  role: "manager" | "accountant";
  plan: "starter" | "pro" | null;
};

function subscribeToAccountantAuthHandoff(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(accountantAuthHandoffEvent, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(accountantAuthHandoffEvent, onChange);
  };
}

function hasVerifiedAccountantJoinHandoff() {
  return typeof window !== "undefined"
    && new URLSearchParams(window.location.search).get("join") === "1"
    && window.sessionStorage.getItem(accountantAuthHandoffKey) === "1";
}

function getServerAccountantJoinHandoff() {
  return false;
}

function clearAccountantAuthHandoff() {
  window.sessionStorage.removeItem(accountantAuthHandoffKey);
  window.dispatchEvent(new Event(accountantAuthHandoffEvent));
}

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

function formatRelativeBellTime(value: string, locale: Locale) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "";
  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  const localeTag = locale === "fr" ? "fr-DZ" : locale === "ar" ? "ar-DZ" : "en-DZ";
  const relativeTime = new Intl.RelativeTimeFormat(localeTag, { numeric: "auto", style: "narrow" });
  if (elapsedSeconds < 60) return relativeTime.format(-Math.floor(elapsedSeconds), "second");
  if (elapsedSeconds < 3600) return relativeTime.format(-Math.floor(elapsedSeconds / 60), "minute");
  if (elapsedSeconds < 86400) return relativeTime.format(-Math.floor(elapsedSeconds / 3600), "hour");
  return relativeTime.format(-Math.floor(elapsedSeconds / 86400), "day");
}

function getAccountantNotificationClassName(notification: TeamNotification) {
  const classes = ["notification-item"];
  if (!notification.is_read) classes.push("unread");
  if (notification.type === "nudge" || notification.type === "reminder") {
    classes.push("deadline-reminder");
  }
  if (isOverdueWorkspaceNotification(notification)) {
    classes.push("deadline-overdue");
  }
  return classes.join(" ");
}

function AccountantWorkspaceFrame({
  accountEmail,
  chrome,
  children,
  locale,
  loading = false,
  onLocaleChange,
  onSectionChange,
  onFocusNotificationTarget,
  onRotateAccessCode,
  section,
}: {
  accountEmail: string;
  chrome: AccountantWorkspaceChrome | null;
  children: ReactNode;
  locale: Locale;
  loading?: boolean;
  onLocaleChange: (locale: Locale) => void;
  onSectionChange: (section: AccountantView) => void;
  onFocusNotificationTarget?: (notification: TeamNotification) => void;
  onRotateAccessCode?: () => Promise<void>;
  section: AccountantView;
}) {
  const t = useCallback((text: string) => translate(locale, text), [locale]);
  const [showNotifications, setShowNotifications] = useState(false);
  const [showWorkspaceAccessModal, setShowWorkspaceAccessModal] = useState(false);
  const [copiedAccessCode, setCopiedAccessCode] = useState(false);
  const [copyAccessCodeError, setCopyAccessCodeError] = useState("");
  const [rotatingAccessCode, setRotatingAccessCode] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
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

  const accountName = chrome?.userProfile.fullName?.trim() || accountEmail.split("@")[0] || t("Accountant");
  const initials = accountName.trim().split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase() || "A";
  const publicWorkspaceId = chrome
    ? chrome.publicWorkspaceId || "WS-00001"
    : loading ? "Loading…" : "WS-00001";
  const homeHref = chrome?.workspaceId
    ? `/accountant?workspaceId=${encodeURIComponent(chrome.workspaceId)}&view=messages`
    : "/accountant?view=messages";
  const contactReturnHref = chrome?.workspaceId
    ? `/accountant?workspaceId=${encodeURIComponent(chrome.workspaceId)}&view=${section}`
    : `/accountant?view=${section}`;
  const accessCode = chrome?.accessCode.trim() || "";
  const accessQrCode = chrome?.qrCode || "";
  const sectionName = t(section[0].toUpperCase() + section.slice(1));
  const sections: AccountantView[] = ["messages", "documents", "settings"];

  async function copyWorkspaceAccessCode() {
    if (!accessCode) return;
    setCopiedAccessCode(false);
    setCopyAccessCodeError("");
    try {
      await navigator.clipboard.writeText(accessCode);
      setCopiedAccessCode(true);
    } catch (error: unknown) {
      console.error("Could not copy the accountant workspace access code:", error);
      setCopyAccessCodeError("Could not copy the access code. Select and copy it manually.");
    }
  }

  async function rotateAccessCode() {
    if (!onRotateAccessCode || rotatingAccessCode) return;
    if (!window.confirm(t("Regenerate your Accountant connection code? The current QR and code will stop working for new connections."))) {
      return;
    }
    setRotatingAccessCode(true);
    setCopyAccessCodeError("");
    try {
      await onRotateAccessCode();
      setCopiedAccessCode(false);
    } catch (error: unknown) {
      setCopyAccessCodeError(error instanceof Error ? error.message : "Could not regenerate the connection code.");
    } finally {
      setRotatingAccessCode(false);
    }
  }

  return (
    <div className={`app-shell accountant-workspace-shell${sidebarOpen ? "" : " sidebar-collapsed"}`} dir={locale === "ar" ? "rtl" : "ltr"} lang={locale}>
      <aside className={`sidebar${sidebarOpen ? "" : " collapsed"}`}>
        <div className="sidebar-top-row">
          <Link aria-label="CountaDocs home" className="brand" href={homeHref} onClick={() => onSectionChange("messages")}>
            <span className="brand-mark"><Image alt="" height={1315} priority src="/countadocs-mark.png" unoptimized width={1600} /></span>
            <span>Counta<strong>Docs</strong></span>
          </Link>
          <button className="hamburger-button" aria-label={t("Toggle sidebar")} onClick={() => setSidebarOpen((open) => !open)} type="button">
            <svg viewBox="0 0 24 24"><path d="M3 6h18M3 12h18M3 18h18" /></svg>
          </button>
        </div>
        <div className="workspace-label">{t("WORKSPACE")}</div>
        <nav aria-label={t("Accountant workspace sections")} className="side-nav">
          {sections.slice(0, 2).map((item) => (
            <button aria-current={section === item ? "page" : undefined} className={`nav-item${section === item ? " active" : ""}`} disabled={loading} key={item} onClick={() => onSectionChange(item)} type="button">
              <AccountantSectionIcon section={item} /><span>{t(item[0].toUpperCase() + item.slice(1))}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <nav aria-label={t("Account settings")} className="side-nav sidebar-utility">
            <button aria-current={section === "settings" ? "page" : undefined} className={`nav-item${section === "settings" ? " active" : ""}`} disabled={loading} onClick={() => onSectionChange("settings")} type="button">
              <AccountantSectionIcon section="settings" /><span>{t("Settings")}</span>
            </button>
            <Link
              aria-label={t("Contact")}
              className="nav-item"
              href={`/contact?returnTo=${encodeURIComponent(contactReturnHref)}`}
            >
              <svg aria-hidden="true" fill="none" height="18" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="18">
                <circle cx="12" cy="12" r="9" />
                <path d="M3 12h18M12 3a14.5 14.5 0 0 1 0 18M12 3a14.5 14.5 0 0 0 0 18" />
              </svg>
              <span>{t("Contact")}</span>
            </Link>
          </nav>
          <div className="sidebar-profile">
            <span className="avatar avatar-dark">{initials}</span>
            <div className="profile-copy"><strong>{accountName}</strong><span>{t("Accountant")}</span></div>
          </div>
        </div>
      </aside>
      <main aria-busy={loading || undefined} className={`main-area${sidebarOpen ? "" : " collapsed"}`}>
        <header className="topbar">
          <div className="breadcrumbs">
            <span>{t("Workspace")}</span>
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
                disabled={loading}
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
                    <strong style={{ color: "#163826" }}>{t("Notifications")}</strong>
                    {notifications.length > 0 && (
                      <button
                        disabled={unreadCount === 0}
                        onClick={() => {
                          if (chrome?.onMarkNotificationsRead) void chrome.onMarkNotificationsRead();
                        }}
                        type="button"
                      >
                        {t("Mark all as read")}
                      </button>
                    )}
                  </div>
                  {notifications.length > 0 ? (
                    <div className="notification-list">
                      {notifications.map((notification) => (
                        <button
                          className={getAccountantNotificationClassName(notification)}
                          key={notification.id}
                          onClick={() => {
                            if (chrome?.onMarkNotificationsRead && !notification.is_read) {
                              void chrome.onMarkNotificationsRead(notification.id);
                            }
                            let opensDocumentsTarget = notification.type === "nudge" || notification.type === "reminder";
                            if (notification.target_url) {
                              try {
                                const targetUrl = new URL(notification.target_url, window.location.origin);
                                opensDocumentsTarget = targetUrl.origin === window.location.origin
                                  && targetUrl.pathname === "/accountant"
                                  && targetUrl.searchParams.get("view") === "documents";
                              } catch (targetError: unknown) {
                                console.warn("Ignoring an invalid workspace notification destination:", targetError);
                              }
                            }
                            if (
                              notification.related_file_id
                              || opensDocumentsTarget
                            ) {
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
                            <span className="notification-item-heading">
                              <strong>{t(notification.title)}</strong>
                              <time dateTime={notification.created_at}>{formatRelativeBellTime(notification.created_at, locale)}</time>
                            </span>
                            <span>{t(notification.message)}</span>
                          </span>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="notification-empty">
                              <strong>{t("You are all caught up!")}</strong>
                              <span>{t("Workspace notifications will show here.")}</span>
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
              <span>{t("Workspace Access")}</span>
            </button>
            <button aria-label={t("Open account settings")} className="top-profile" onClick={() => onSectionChange("settings")} type="button">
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
              maxHeight: "calc(100vh - 32px)",
              overflowY: "auto",
              boxShadow: "0 20px 40px rgba(0,0,0,0.2)",
              textAlign: "center",
              position: "relative",
            }}
          >
            <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", marginBottom: "16px", gap: "16px" }}>
              <div style={{ textAlign: "left", flex: 1 }}>
                <h2 id="workspace-access-modal-title" style={{ margin: "0 0 6px", color: "#163826", fontSize: "26px", fontWeight: 650, letterSpacing: "-0.8px" }}>
                  {t("Accountant Connection")}
                </h2>
                <div style={{ margin: "0 0 4px" }}>
                  <span style={{ display: "inline-block", background: "#F2F8F4", border: "1px solid #1E6543", color: "#166534", padding: "1px 7px", borderRadius: "4px", fontSize: "11px", fontWeight: 700 }}>
                    {t("Accountant")}: {publicWorkspaceId}
                  </span>
                </div>
              </div>
              <button
                aria-label={t("Close dialog")}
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
            <p style={{ margin: "0 0 8px", color: "#475E51", fontSize: "11px", fontWeight: 700, letterSpacing: "0.6px", textTransform: "uppercase" }}>
              {t("Accountant connection code")}
            </p>
            {accessCode && accessQrCode ? (
              <>
                <div style={{ display: "flex", justifyContent: "center", margin: "0 auto 12px" }}>
                  <Image
                    alt={t("QR code for the Accountant connection code")}
                    height={170}
                    src={accessQrCode}
                    style={{ display: "block", width: "170px", height: "170px", border: "1.5px solid #E5E7EB", borderRadius: "10px", padding: "6px", background: "#FFFFFF" }}
                    unoptimized
                    width={170}
                  />
                </div>
                <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", margin: "0 0 16px", padding: "8px 10px", border: "1.5px dashed #1E6543", borderRadius: "8px", background: "#F7FBF8" }}>
                  <span style={{ color: "#163826", fontSize: "18px", fontWeight: 800, letterSpacing: "2px", userSelect: "text" }}>
                    {accessCode}
                  </span>
                  <button
                    aria-label={t(copiedAccessCode ? "Accountant connection code copied" : "Copy Accountant connection code")}
                    onClick={() => void copyWorkspaceAccessCode()}
                    style={{
                      background: copiedAccessCode ? "#15803D" : "#1E6543",
                      border: "none",
                      borderRadius: "5px",
                      color: "#FFFFFF",
                      cursor: "pointer",
                      fontSize: "12px",
                      fontWeight: 600,
                      padding: "5px 12px",
                    }}
                    type="button"
                  >
                    {t(copiedAccessCode ? "Copied!" : "Copy")}
                  </button>
                </div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "11px", fontWeight: 600, color: "#1E6543", background: "#EAF6F0", padding: "5px 10px", borderRadius: "9999px" }}>
                    {t("Permanent · until regenerated")}
                  </span>
                  <a
                    download={`CountaDocs-Accountant-QR-${publicWorkspaceId}-${accessCode}.png`}
                    href={accessQrCode}
                    style={{ fontSize: "11px", fontWeight: 600, color: "#1E6543", textDecoration: "none", border: "1px solid #C7E5D2", borderRadius: "6px", padding: "5px 10px", background: "#FFFFFF" }}
                  >
                    {t("Download QR")}
                  </a>
                  {onRotateAccessCode && (
                    <button
                      disabled={rotatingAccessCode}
                      onClick={() => void rotateAccessCode()}
                      style={{
                        border: "1px solid #C7E5D2",
                        borderRadius: "6px",
                        padding: "5px 10px",
                        color: "#1E6543",
                        background: "#FFFFFF",
                        cursor: rotatingAccessCode ? "wait" : "pointer",
                        font: "inherit",
                        fontSize: "11px",
                        fontWeight: 600,
                      }}
                      type="button"
                    >
                      {t(rotatingAccessCode ? "Regenerating…" : "Regenerate code")}
                    </button>
                  )}
                </div>
                <p style={{ margin: "10px 0 0", color: "#6B7280", fontSize: "12px" }}>
                  {t("Share this QR or code with your Manager. They must enter the verified email you use to sign in. Both methods connect to this account. Regenerating invalidates this code for future connections.")}
                </p>
              </>
            ) : chrome ? (
              <p role="alert" style={{ margin: "0 0 16px", color: "#9B1C1C", fontSize: "13px" }}>
                {t("Workspace access details could not be loaded. Refresh the page to try again.")}
              </p>
            ) : (
              <p role="status" style={{ margin: "0 0 16px", color: "#6B7280", fontSize: "13px" }}>
                {t("Loading Accountant connection code...")}
              </p>
            )}
            {copyAccessCodeError && <p role="alert" style={{ margin: "8px 0 0", color: "#B91C1C", fontSize: "12px" }}>{t(copyAccessCodeError)}</p>}
          </section>
        </div>
      )}
    </div>
  );
}

export default function AccountantPage() {
  const router = useRouter();
  const immediateJoinHandoff = useSyncExternalStore(
    subscribeToAccountantAuthHandoff,
    hasVerifiedAccountantJoinHandoff,
    getServerAccountantJoinHandoff,
  );
  const [pageState, setPageState] = useState<PageState>("loading");
  const locale = useLocale();
  const t = useCallback((text: string) => translate(locale, text), [locale]);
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
  const [joinOnly, setJoinOnly] = useState(false);
  const [joiningAdditionalWorkspace, setJoiningAdditionalWorkspace] = useState(() =>
    typeof window !== "undefined" && new URLSearchParams(window.location.search).get("addAnother") === "1"
  );
  const [accountantView, setAccountantView] = useState<AccountantView>("messages");
  const accountantViewRef = useRef(accountantView);
  const [error, setError] = useState("");
  const [restoreTimedOut, setRestoreTimedOut] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [workspaceChrome, setWorkspaceChrome] = useState<AccountantWorkspaceChrome | null>(null);
  const loginUrl = invite
    ? `/?role=accountant&invite=${encodeURIComponent(invite)}`
    : "/?role=accountant";

  useLayoutEffect(() => {
    document.documentElement.removeAttribute("data-app-restore");
    const params = new URLSearchParams(window.location.search);
    if (params.get("switcher") === "1" || params.get("join") === "1") return;
    const preservedWorkspaceId = params.get("workspaceId")
      || window.sessionStorage.getItem("accountant-workspace-id")
      || window.localStorage.getItem("accountant-workspace-id");
    const activeWorkspace = window.sessionStorage.getItem("accountant-workspace-active") === "1"
      || window.localStorage.getItem("accountant-workspace-active") === "1";
    if (preservedWorkspaceId || activeWorkspace) {
      queueMicrotask(() => {
        setWorkspaceId(preservedWorkspaceId);
        setJoinOnly(false);
        setPageState("workspace");
      });
    }
  }, []);

  function handleLocaleChange(nextLocale: Locale) {
    saveLocalePreference(nextLocale);
  }

  function handleAccountantViewChange(nextView: AccountantView) {
    accountantViewRef.current = nextView;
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
    const supabase = getSupabaseClient();
    const token = accessToken || (supabase ? await getServerManagedAccessToken(supabase) : null);
    if (!token) throw new Error("Sign in again to join this workspace.");
    setAccessToken(token);
    const response = await fetch(`/api/auth/manager-access?workspaceId=${encodeURIComponent(managerId)}`, {
      cache: "no-store",
      headers: { Authorization: `Bearer ${token}` },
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
    setJoinOnly(false);
    setJoiningAdditionalWorkspace(false);
    setPageState("workspace");
    window.sessionStorage.setItem("accountant-workspace-id", managerId);
    window.sessionStorage.setItem("accountant-workspace-view", accountantView);
    window.sessionStorage.setItem("accountant-workspace-active", "1");
    window.localStorage.setItem("accountant-workspace-id", managerId);
    window.localStorage.setItem("accountant-workspace-view", accountantView);
    window.localStorage.setItem("accountant-workspace-active", "1");
    clearAccountantAuthHandoff();
    const url = new URL(window.location.href);
    url.pathname = "/accountant";
    url.search = "";
    url.searchParams.set("workspaceId", managerId);
    url.searchParams.set("view", accountantView);
    window.history.replaceState(null, "", `${url.pathname}?${url.searchParams.toString()}`);
  }

  async function openJoinAnotherWorkspace() {
    setError("");
    try {
      const supabase = getSupabaseClient();
      const token = accessToken || (supabase ? await getServerManagedAccessToken(supabase) : null);
      if (!token) {
        setError("Sign in again to access the workspace team.");
        return;
      }

      setAccessToken(token);
      setWorkspaceId(null);
      setJoiningAdditionalWorkspace(true);
      setJoinOnly(true);
      setPageState("workspace");
      router.push("/accountant?join=1&addAnother=1");
    } catch (joinError: unknown) {
      setError(joinError instanceof Error ? joinError.message : "Could not restore your sign-in session.");
    }
  }

  function returnToAccountantWorkspace() {
    const savedWorkspaceId = window.sessionStorage.getItem("accountant-workspace-id")
      || window.localStorage.getItem("accountant-workspace-id");
    if (!savedWorkspaceId) {
      setError("Could not find your saved workspace. Please reload and try again.");
      return;
    }

    const url = new URL(window.location.href);
    url.pathname = "/accountant";
    url.search = "";
    url.searchParams.set("workspaceId", savedWorkspaceId);
    url.searchParams.set("view", accountantView);
    window.history.replaceState(null, "", `${url.pathname}?${url.searchParams.toString()}`);
    clearAccountantAuthHandoff();
    setError("");
    setWorkspaceId(savedWorkspaceId);
    setJoinOnly(false);
    setJoiningAdditionalWorkspace(false);
    setPageState("workspace");
  }

  useEffect(() => {
    let active = true;
    const finishRestore = (state: Exclude<PageState, "loading">) => {
      if (active) setPageState(state);
    };

    async function restoreAccountant() {
      const params = new URLSearchParams(window.location.search);
      const requestedView = params.get("view");
      const storedView = window.sessionStorage.getItem("accountant-workspace-view")
        || window.localStorage.getItem("accountant-workspace-view");
      if (requestedView === "documents" || requestedView === "settings" || requestedView === "messages") {
        accountantViewRef.current = requestedView;
        setAccountantView(requestedView);
      } else if (storedView === "documents" || storedView === "settings" || storedView === "messages") {
        accountantViewRef.current = storedView;
        setAccountantView(storedView);
      }
      const urlWorkspaceId = params.get("workspaceId");
      const storedWorkspaceId = window.sessionStorage.getItem("accountant-workspace-id")
        || window.localStorage.getItem("accountant-workspace-id");
      const activeWorkspaceMarker = window.sessionStorage.getItem("accountant-workspace-active") === "1"
        || window.localStorage.getItem("accountant-workspace-active") === "1";
      const selectedWorkspaceId = urlWorkspaceId || (params.get("join") === "1" ? null : storedWorkspaceId);
      const preservedWorkspace = Boolean(selectedWorkspaceId || activeWorkspaceMarker);
      const keepPreservedWorkspaceOpen = () => {
        if (!selectedWorkspaceId || !preservedWorkspace) return false;
        setWorkspaceId(selectedWorkspaceId);
        setJoinOnly(false);
        setError("");
        try {
          window.sessionStorage.setItem("accountant-workspace-id", selectedWorkspaceId);
          window.localStorage.setItem("accountant-workspace-id", selectedWorkspaceId);
          window.sessionStorage.setItem("accountant-workspace-active", "1");
          window.localStorage.setItem("accountant-workspace-active", "1");
          window.sessionStorage.setItem("accountant-workspace-view", accountantViewRef.current);
          window.localStorage.setItem("accountant-workspace-view", accountantViewRef.current);
        } catch (storageError: unknown) {
          console.warn("Could not persist the selected Accountant workspace.", storageError);
        }
        finishRestore("workspace");
        return true;
      };
      if (preservedWorkspace && params.get("join") !== "1") {
        const preservedUrl = new URL(window.location.href);
        preservedUrl.searchParams.delete("join");
        if (selectedWorkspaceId) preservedUrl.searchParams.set("workspaceId", selectedWorkspaceId);
        window.history.replaceState(null, "", `${preservedUrl.pathname}?${preservedUrl.searchParams.toString()}`);
      }
      const joiningInvitation = params.get("join") === "1" && !selectedWorkspaceId;
      const verifiedJoinHandoff = joiningInvitation
        && window.sessionStorage.getItem(accountantAuthHandoffKey) === "1";
      const forceSwitcher = params.get("switcher") === "1";
      const hasPendingInvite = params.has("invite");
      if (!verifiedJoinHandoff) setJoinOnly(false);

      const supabase = getSupabaseClient();
      if (!supabase) {
        if (preservedWorkspace) {
          setJoinOnly(false);
          setError("");
          finishRestore("error");
          setError("Supabase authentication is not configured.");
        } else {
          setError("Supabase authentication is not configured.");
          finishRestore("error");
        }
        return;
      }

      try {
        let token: string | null = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            token = await getServerManagedAccessToken(supabase);
            break;
          } catch (attemptError) {
            if (attempt === 2) throw attemptError;
            await new Promise((resolve) => window.setTimeout(resolve, 100 * (attempt + 1)));
            if (!active) return;
          }
        }
        if (!token && (joiningInvitation || hasPendingInvite)) {
          for (let attempt = 0; attempt < 2 && !token; attempt += 1) {
            await new Promise((resolve) => window.setTimeout(resolve, 50));
            if (!active) return;
            token = await getServerManagedAccessToken(supabase);
          }
        }
        if (!active) return;
        if (!token) {
          if (preservedWorkspace) {
            setJoinOnly(false);
            setWorkspaceId(selectedWorkspaceId);
            finishRestore("workspace");
            return;
          }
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
        setAccessToken(token);
        const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
        if (sessionError) throw sessionError;
        setAccountEmail(sessionData.session?.user.email ?? "");

        const accessUrl = selectedWorkspaceId
          ? `/api/auth/manager-access?workspaceId=${encodeURIComponent(selectedWorkspaceId)}`
          : "/api/auth/manager-access";
        const response = await fetch(accessUrl, {
          cache: "no-store",
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(20_000),
        });
        const result = await response.json() as {
          role?: string;
          workspaces?: WorkspaceOption[];
          error?: string;
        };
        if (!active) return;
        if (!response.ok) {
          if (response.status === 401) {
            if (preservedWorkspace) {
              setJoinOnly(false);
              setWorkspaceId(selectedWorkspaceId);
              finishRestore("workspace");
              return;
            }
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
          if (preservedWorkspace) {
            setJoinOnly(false);
            setWorkspaceId(selectedWorkspaceId);
            setError("");
            finishRestore("workspace");
            return;
          }
          setError(result.error || "Could not verify access to this workspace.");
          finishRestore("error");
          return;
        }

        const authorizedWorkspaces = Array.isArray(result.workspaces) ? result.workspaces : [];
        setWorkspaces(authorizedWorkspaces);

        const selectedAccountantWorkspace = authorizedWorkspaces.some((workspace) =>
          workspace.managerId === selectedWorkspaceId && workspace.role === "accountant"
        );
        const hasAccountantMembership = authorizedWorkspaces.some((workspace) => workspace.role === "accountant");
        if (requestedView === "documents" || requestedView === "settings" || requestedView === "messages") {
          accountantViewRef.current = requestedView;
          setAccountantView(requestedView);
          window.sessionStorage.setItem("accountant-workspace-view", requestedView);
          window.localStorage.setItem("accountant-workspace-view", requestedView);
        }
        const accountantWorkspaces = authorizedWorkspaces.filter((workspace) => workspace.role === "accountant");
        if (!selectedWorkspaceId && !joiningInvitation && !hasPendingInvite && (forceSwitcher || accountantWorkspaces.length > 1)) {
          finishRestore("switcher");
          return;
        }
        if (result.role === "manager" && !joiningInvitation && !hasPendingInvite && !selectedAccountantWorkspace) {
          if (hasAccountantMembership) {
            router.replace("/accountant?switcher=1");
          } else if (!keepPreservedWorkspaceOpen()) {
            router.replace("/");
          }
          return;
        }

        if (joiningInvitation && !selectedAccountantWorkspace) {
          setJoinOnly(true);
          setWorkspaceId(null);
          finishRestore("workspace");
          window.history.replaceState(
            null,
            "",
            params.get("addAnother") === "1" ? "/accountant?join=1&addAnother=1" : "/accountant?join=1",
          );
          return;
        }
        const shouldShowJoinGate = !selectedAccountantWorkspace
          && !preservedWorkspace
          && !hasAccountantMembership
          && hasPendingInvite;
        if (shouldShowJoinGate) {
          setJoinOnly(true);
          setWorkspaceId(null);
          finishRestore("workspace");
          return;
        }

        if (result.role !== "accountant" && !selectedAccountantWorkspace) {
          if (hasAccountantMembership) {
            router.replace("/accountant?switcher=1");
          } else if (!keepPreservedWorkspaceOpen()) {
            router.replace("/");
          }
          return;
        }

        const selectedWorkspace = authorizedWorkspaces.find((workspace) =>
          workspace.managerId === selectedWorkspaceId && workspace.role === "accountant"
        ) ?? (selectedWorkspaceId && (preservedWorkspace || result.role === "accountant")
          ? {
            managerId: selectedWorkspaceId,
            name: "Manager workspace",
            role: "accountant" as const,
            plan: null,
          }
          : !selectedWorkspaceId
            ? authorizedWorkspaces.find((workspace) => workspace.role === "accountant") ?? null
            : null);
        setWorkspaceId(selectedWorkspace?.managerId ?? null);
        if (selectedWorkspace) setJoinOnly(false);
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
        finishRestore("workspace");
      } catch (restoreError: unknown) {
        if (!active) return;
        const didTimeOut = restoreError instanceof DOMException && restoreError.name === "TimeoutError";
        setRestoreTimedOut(didTimeOut);
        setError(didTimeOut
          ? "Workspace sign-in took too long. Reload the page to try again."
          : restoreError instanceof Error ? restoreError.message : "Could not restore the accountant session.");
        finishRestore("error");
      }
    }

    void restoreAccountant();
    return () => {
      active = false;
    };
  }, [invite, loginUrl, router]);

  async function signOut(destination = "/?role=accountant&mode=login") {
    setSigningOut(true);
    setError("");
    clearAccountantWorkspaceCache();
    clearAccountantAuthHandoff();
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

  async function rotateAccountantAccessCode() {
    if (!accessToken) throw new Error("Sign in again before changing your connection code.");
    const response = await fetch("/api/accountant/access-code", {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const result = await response.json() as {
      data?: { accessCode: string; qrCode: string; publicWorkspaceId: string };
      error?: string;
    };
    if (!response.ok || !result.data) {
      throw new Error(result.error || "Could not regenerate the Accountant connection code.");
    }
    setWorkspaceChrome((current) => current ? {
      ...current,
      accessCode: result.data!.accessCode,
      qrCode: result.data!.qrCode,
      publicWorkspaceId: result.data!.publicWorkspaceId,
    } : current);
  }

  if (pageState === "loading" && !immediateJoinHandoff) {
    return (
      <AccountantWorkspaceFrame
        accountEmail={accountEmail}
        chrome={workspaceChrome}
        loading
        locale={locale}
        onLocaleChange={handleLocaleChange}
        onSectionChange={handleAccountantViewChange}
        section={accountantView}
      >
        <section aria-busy="true" className="team-workspace">
          <p role="status">{t("Loading your workspace…")}</p>
        </section>
      </AccountantWorkspaceFrame>
    );
  }

  if (pageState === "error") {
    return (
      <main className="accountant-gate">
        <section className="accountant-gate-card">
          <Link className="accountant-brand" href="/">Counta<strong>Docs</strong></Link>
          <h1>{t("Could not open your workspace")}</h1>
          <p className="team-error" role="alert">{t(error)}</p>
          {restoreTimedOut && (
            <button className="secondary-button" onClick={() => window.location.reload()} type="button">
              Reload workspace
            </button>
          )}
          <Link className="secondary-button" href={loginUrl}>{t("Return to sign in")}</Link>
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
            <h1>{t("Choose a workspace")}</h1>
            <p>{t("Only workspaces assigned to your authenticated account are shown here.")}</p>
            <div className="workspace-switcher-list">
              {workspaces.map((workspace) => (
                <a
                  className="workspace-switcher-option"
                  href={workspace.role === "manager"
                    ? "/"
                    : `/accountant?workspaceId=${encodeURIComponent(workspace.managerId)}`}
                  key={`${workspace.managerId}-${workspace.role}`}
                >
                  <span><strong>{workspace.name}</strong><small>{t(workspace.role === "manager" ? "Manager workspace" : "Accountant membership")}</small></span>
                  <span>{workspace.plan ? t(workspace.plan === "pro" ? "Pro Plan" : "Starter Plan") : t("No active plan")}</span>
                </a>
              ))}
            </div>
            {invite && (
              <a className="secondary-button workspace-switcher-join" href={`/accountant?join=1&invite=${encodeURIComponent(invite)}`}>
                {t("Join another workspace with this invitation")}
              </a>
            )}
          </section>
        </main>
      </div>
    );
  }

  if (joinOnly || immediateJoinHandoff) {
    return (
      <div className="auth-shell accountant-verification-shell" dir={locale === "ar" ? "rtl" : "ltr"} lang={locale}>
        <header className="auth-header">
          <Link aria-label="CountaDocs home" className="public-brand" href="/">
            <span className="brand-mark"><Image alt="" height={1315} priority src="/countadocs-mark.png" unoptimized width={1600} /></span>
            <span>Counta<strong>Docs</strong></span>
          </Link>
          <div className="public-actions">
            <LanguagePicker locale={locale} onChange={handleLocaleChange} />
          </div>
        </header>
        <main className="auth-main auth-main-centered accountant-verification-main">
          <div className="auth-panel">
            {error && <p className="team-error" role="alert">{t(error)}</p>}
            {joiningAdditionalWorkspace && (
              <Link
                className="accountant-join-back"
                href={`/accountant?view=${accountantView}`}
                onClick={(event) => {
                  event.preventDefault();
                  returnToAccountantWorkspace();
                }}
              >
                <svg aria-hidden="true" fill="none" height="16" viewBox="0 0 24 24" width="16">
                  <path d="M19 12H5m7 7-7-7 7-7" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" />
                </svg>
                {t("Back to workspace")}
              </Link>
            )}
            <WorkspaceTeam
              key={`accountant-${workspaceId ?? "join"}`}
              accessToken={accessToken}
              accountEmail={accountEmail}
              joinOnly
              joiningAdditionalWorkspace={joiningAdditionalWorkspace}
              onSwitchAccount={() => void signOut("/?role=accountant")}
              onWorkspaceJoined={handleWorkspaceJoined}
              focusFileId={focusFileId}
              focusMessageId={focusMessageId}
              role="accountant"
              workspaceId={null}
            />
          </div>
        </main>
        <footer className="public-footer">
          <Link aria-label="CountaDocs home" className="public-brand" href="/">
            <span className="brand-mark"><Image alt="" height={1315} src="/countadocs-mark.png" unoptimized width={1600} /></span>
            <span>Counta<strong>Docs</strong></span>
          </Link>
          <span>{t("Secure document collection for accounting teams.")}</span>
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
      onRotateAccessCode={rotateAccountantAccessCode}
      onSectionChange={handleAccountantViewChange}
      section={accountantView}
    >
      <>
        {!joinOnly && (
          <WorkspaceNotificationPrompt
            accessToken={accessToken}
            role="accountant"
            workspaceId={workspaceId}
          />
        )}
        {error && <p className="team-error" role="alert">{t(error)}</p>}
        <WorkspaceTeam
          key={`accountant-${workspaceId ?? "join"}`}
          accessToken={accessToken}
          accountEmail={accountEmail}
          joinOnly={joinOnly}
          onJoinAnotherWorkspace={openJoinAnotherWorkspace}
          onSignOut={() => void signOut()}
          onSwitchAccount={() => void signOut("/?role=accountant&mode=login")}
          onWorkspaceChromeChange={setWorkspaceChrome}
          onWorkspaceJoined={handleWorkspaceJoined}
          focusFileId={focusFileId}
          focusMessageId={focusMessageId}
          accountantView={accountantView}
          onAccountantViewChange={handleAccountantViewChange}
          role="accountant"
          signingOut={signingOut}
          workspaceId={workspaceId}
        />
      </>
    </AccountantWorkspaceFrame>
  );
}
