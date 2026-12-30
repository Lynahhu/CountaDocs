"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { FormEvent, ReactNode } from "react";
import { useLocale } from "@/lib/locale";
import type { Locale } from "@/lib/locale";
import { translate } from "@/lib/translations";

export type AccountantConversationMessage = {
  id: string;
  sender_id: string;
  sender_role?: "manager" | "accountant";
  sender_name: string;
  content: string;
  created_at: string;
  read_by: string[];
  read_by_ids: string[];
  is_read?: boolean;
  pinned_at?: string | null;
  reply_to_message_id?: string | null;
  forwarded_from_message_id?: string | null;
  edited_at?: string | null;
};

function formatConversationTime(value: string, locale: Locale) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "";
  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  const units: Array<{ size: number; unit: Intl.RelativeTimeFormatUnit }> = [
    { size: 31_536_000, unit: "year" },
    { size: 2_592_000, unit: "month" },
    { size: 86_400, unit: "day" },
    { size: 3_600, unit: "hour" },
    { size: 60, unit: "minute" },
    { size: 1, unit: "second" },
  ];
  const selectedUnit = units.find(({ size }) => elapsedSeconds >= size) ?? units[units.length - 1];
  const localeTag = locale === "fr" ? "fr-DZ" : locale === "ar" ? "ar-DZ" : "en-DZ";
  return new Intl.RelativeTimeFormat(localeTag, { numeric: "auto" }).format(
    -Math.floor(elapsedSeconds / selectedUnit.size),
    selectedUnit.unit,
  );
}

function ActionIcon({ name }: { name: "info" | "edit" | "reply" | "forward" | "pin" | "copy" | "delete" }) {
  const paths: Record<typeof name, ReactNode> = {
    info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></>,
    edit: <path d="m15 5 4 4M4 20l4.3-.9L19 8.4a2.1 2.1 0 0 0-3-3L5.3 16.1 4 20Z" />,
    reply: <><path d="m9 8-5 4 5 4" /><path d="M4 12h8a6 6 0 0 1 6 6" /></>,
    forward: <><path d="m15 6 5 6-5 6" /><path d="M20 12H9a5 5 0 0 0-5 5" /></>,
    pin: <><path d="M12 17v5M8 3h8l-1 7 3 3H6l3-3-1-7Z" /></>,
    copy: <><rect x="8" y="8" width="11" height="11" rx="2" /><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" /></>,
    delete: <><path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5" /></>,
  };
  return (
    <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="15">
      {paths[name]}
    </svg>
  );
}

export default function AccountantMessagesView({
  currentUserId,
  currentRole = "accountant",
  managerName,
  messages,
  onSend,
  onEditMessage,
  onForwardMessage,
  onTogglePin,
  onDeleteMessage,
  messageDraft,
  onMessageDraftChange,
  sending,
  typingSenderName,
  workspaceName,
}: {
  currentUserId: string;
  currentRole?: "manager" | "accountant";
  managerName: string;
  messages: AccountantConversationMessage[];
  onSend: (event: FormEvent<HTMLFormElement>, options?: { replyToMessageId?: string | null }) => void;
  onEditMessage: (messageId: string, content: string) => Promise<void>;
  onForwardMessage?: (message: AccountantConversationMessage) => Promise<void>;
  onTogglePin?: (messageId: string, pinned: boolean) => Promise<void>;
  onDeleteMessage?: (messageId: string) => Promise<void>;
  messageDraft: string;
  onMessageDraftChange: (value: string) => void;
  sending: boolean;
  typingSenderName?: string | null;
  workspaceName: string;
}) {
  const locale = useLocale();
  const t = (text: string) => translate(locale, text);
  const localeTag = locale === "fr" ? "fr-DZ" : locale === "ar" ? "ar-DZ" : "en-DZ";
  const [search, setSearch] = useState("");
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [replyingToMessageId, setReplyingToMessageId] = useState<string | null>(null);
  const [openActionsId, setOpenActionsId] = useState<string | null>(null);
  const [openMessageInfoId, setOpenMessageInfoId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [actionsMenuPosition, setActionsMenuPosition] = useState<{ top: number; left: number } | null>(null);
  const actionsMenuRef = useRef<HTMLDivElement>(null);
  const [editedMessageIds, setEditedMessageIds] = useState<Set<string>>(() => new Set());
  const [editError, setEditError] = useState("");
  const [toastMessage, setToastMessage] = useState("");
  const [activePinnedMessageId, setActivePinnedMessageId] = useState<string | null>(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  const prevMessageCountRef = useRef(0);
  const lastMessage = messages[messages.length - 1];
  const managerInitials = managerName.trim().split(/\s+/).length > 1
    ? managerName.trim().split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase()
    : managerName.slice(0, 2).toUpperCase();
  const conversationMatches = `${managerName} ${workspaceName}`.toLowerCase().includes(search.trim().toLowerCase());
  const messageBeingEdited = messages.find((message) => message.id === editingMessageId) ?? null;
  const replyingToMessage = messages.find((message) => message.id === replyingToMessageId) ?? null;

  const pinnedMessages = messages
    .filter((message): message is AccountantConversationMessage & { pinned_at: string } => Boolean(message.pinned_at))
    .sort((a, b) => (Date.parse(a.pinned_at) - Date.parse(b.pinned_at)) || (Date.parse(a.created_at) - Date.parse(b.created_at)))
    .slice(0, 3);
  const selectedPinnedIndex = pinnedMessages.findIndex((message) => message.id === activePinnedMessageId);
  const activePinnedIndex = selectedPinnedIndex >= 0 ? selectedPinnedIndex : 0;
  const activePinnedMessage = pinnedMessages[activePinnedIndex] ?? null;
  const openActionsMessage = messages.find((message) => message.id === openActionsId) ?? null;

  useEffect(() => () => {
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
  }, []);

  useEffect(() => {
    if (editingMessageId || replyingToMessageId) composerRef.current?.focus();
  }, [editingMessageId, replyingToMessageId]);

  useEffect(() => {
    if (!openActionsId) return;
    const positionMenu = () => {
      const trigger = document.querySelector<HTMLElement>(`[data-message-actions-trigger="${openActionsId}"]`);
      const bubble = trigger?.closest(".message-bubble")?.getBoundingClientRect();
      const menu = actionsMenuRef.current;
      if (!bubble || !menu) return;
      const width = menu.offsetWidth || 172;
      const height = menu.offsetHeight || 220;
      const sent = Boolean(trigger?.closest(".message-row.sent"));
      const left = sent ? bubble.right - width : bubble.left;
      const preferredTop = bubble.top - height + 1;
      const top = preferredTop >= 8 ? preferredTop : Math.min(window.innerHeight - height - 8, bubble.bottom - 1);
      setActionsMenuPosition({
        top: Math.max(8, top),
        left: Math.max(8, Math.min(window.innerWidth - width - 8, left)),
      });
    };
    const frame = window.requestAnimationFrame(positionMenu);
    return () => window.cancelAnimationFrame(frame);
  }, [openActionsId, openMessageInfoId, confirmDeleteId]);

  useEffect(() => {
    if (!openActionsId) return;
    const closeMenu = () => {
      setOpenActionsId(null);
      setActionsMenuPosition(null);
      setOpenMessageInfoId(null);
      setConfirmDeleteId(null);
    };
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (actionsMenuRef.current?.contains(target)) return;
      const trigger = target.closest<HTMLElement>("[data-message-actions-trigger]");
      if (trigger?.dataset.messageActionsTrigger === openActionsId) return;
      closeMenu();
    };
    const closeOnScroll = (event: Event) => {
      if (event.target instanceof Node && actionsMenuRef.current?.contains(event.target)) return;
      closeMenu();
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeMenu();
    };
    document.addEventListener("pointerdown", closeOnOutsidePointer, true);
    document.addEventListener("scroll", closeOnScroll, true);
    window.addEventListener("scroll", closeOnScroll, true);
    window.addEventListener("wheel", closeOnScroll, { capture: true, passive: true });
    window.addEventListener("touchmove", closeOnScroll, { capture: true, passive: true });
    window.addEventListener("resize", closeMenu);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer, true);
      document.removeEventListener("scroll", closeOnScroll, true);
      window.removeEventListener("scroll", closeOnScroll, true);
      window.removeEventListener("wheel", closeOnScroll, true);
      window.removeEventListener("touchmove", closeOnScroll, true);
      window.removeEventListener("resize", closeMenu);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [openActionsId]);

  useEffect(() => {
    const history = historyRef.current;
    if (!history) return;
    if (messages.length > prevMessageCountRef.current) {
      history.scrollTop = history.scrollHeight;
    }
    prevMessageCountRef.current = messages.length;
  }, [messages.length]);

  function showToast(label: string) {
    setToastMessage(label);
    window.setTimeout(() => setToastMessage((current) => (current === label ? "" : current)), 1800);
  }

  function jumpToMessage(messageId: string) {
    const history = historyRef.current;
    const target = document.getElementById(`team-message-${messageId}`);
    if (!history || !target) return;
    const historyBounds = history.getBoundingClientRect();
    const targetBounds = target.getBoundingClientRect();
    const targetTop = history.scrollTop
      + targetBounds.top
      - historyBounds.top
      - (history.clientHeight - targetBounds.height) / 2;
    history.scrollTo({ top: targetTop, behavior: "smooth" });
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    setHighlightedMessageId(messageId);
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedMessageId(null);
      highlightTimerRef.current = null;
    }, 1800);
  }

  function advancePinnedMessage() {
    if (pinnedMessages.length === 0) return;
    const nextIndex = pinnedMessages.length === 1
      ? activePinnedIndex
      : (activePinnedIndex + 1) % pinnedMessages.length;
    const nextMessage = pinnedMessages[nextIndex];
    setActivePinnedMessageId(nextMessage.id);
    jumpToMessage(nextMessage.id);
  }

  function startEditingMessage(message: AccountantConversationMessage) {
    setEditingMessageId(message.id);
    setReplyingToMessageId(null);
    setEditError("");
    onMessageDraftChange(message.content);
  }

  function cancelEditingMessage() {
    setEditingMessageId(null);
    setEditError("");
    onMessageDraftChange("");
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const content = messageDraft.trim();
    if (!content || sending) return;
    if (!editingMessageId) {
      const replyId = replyingToMessageId;
      setReplyingToMessageId(null);
      onSend(event, { replyToMessageId: replyId });
      return;
    }

    setEditError("");
    try {
      await onEditMessage(editingMessageId, content);
      setEditedMessageIds((current) => new Set(current).add(editingMessageId));
      setEditingMessageId(null);
      onMessageDraftChange("");
    } catch (error: unknown) {
      setEditError(error instanceof Error ? error.message : "Could not edit this message.");
    }
  }

  return (
    <section aria-label={t("Manager conversation")} className="messages-workspace">
      <aside className="messages-sidebar">
        <div className="messages-sidebar-heading">
          <h2>{t("Manager conversation")}</h2>
          <span>1</span>
        </div>
        <label className="messages-search">
          <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeWidth="1.8" viewBox="0 0 24 24" width="16"><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 4.5 4.5" /></svg>
          <input aria-label={t("Search conversations")} onChange={(event) => setSearch(event.target.value)} placeholder={t("Search conversations...")} type="search" value={search} />
        </label>
        <div className="messages-conversation-list">
          {conversationMatches ? (
            <button aria-current="true" className="messages-conversation selected" onClick={() => setSearch("")} type="button">
              <span className="messages-avatar avatar-teal">{managerInitials}</span>
              <span className="messages-conversation-copy">
                <span className="messages-conversation-title">
                  <strong>{managerName}</strong>
                  {lastMessage && <time dateTime={lastMessage.created_at}>{formatConversationTime(lastMessage.created_at, locale)}</time>}
                </span>
                <span className="messages-conversation-preview">{lastMessage?.content ?? t("No messages yet. Send the first message.")}</span>
              </span>
            </button>
          ) : <p className="messages-list-empty">{t("No conversations match your search.")}</p>}
        </div>
      </aside>
      <section aria-label={managerName} className="messages-chat">
        <header className="messages-chat-header">
          <span className="messages-avatar avatar-teal">{managerInitials}</span>
          <div><strong>{managerName}</strong><span>{workspaceName}</span></div>
        </header>
        {activePinnedMessage && (
          <button
            aria-label={`${t(pinnedMessages.length > 1 ? "Next pinned message" : "Jump to pinned message")}: ${activePinnedMessage.content}`}
            className="messages-pinned-banner"
            onClick={advancePinnedMessage}
            title={activePinnedMessage.content}
            type="button"
          >
            {pinnedMessages.length > 1 && (
              <span aria-hidden="true" className="messages-pinned-indicator">
                {pinnedMessages.map((pinnedItem, index) => (
                  <i
                    className={`available${index === activePinnedIndex ? " current" : ""}`}
                    key={pinnedItem.id}
                  />
                ))}
              </span>
            )}
            <span aria-hidden="true" className="messages-pinned-pin">
              <ActionIcon name="pin" />
            </span>
            <span className="messages-pinned-preview-text">{activePinnedMessage.content}</span>
            <span aria-hidden="true" className="messages-pinned-arrow">
              <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="16"><path d="m7 10 5 5 5-5" /></svg>
            </span>
          </button>
        )}
        <div aria-live="polite" className="messages-chat-history" ref={historyRef}>
          {messages.length > 0 ? messages.map((message) => {
            const isOwnMessage = message.sender_role
              ? currentRole === "accountant"
                ? message.sender_role !== "manager" && (message.sender_id === currentUserId || message.sender_role === "accountant")
                : message.sender_id === currentUserId && message.sender_role === currentRole
              : message.sender_id === currentUserId;
            const readBy = message.read_by.filter((name) => name !== message.sender_name);
            const isMessageRead = typeof message.is_read === "boolean" ? message.is_read : readBy.length > 0;
            const showBlueReceipt = isOwnMessage ? isMessageRead : true;
            const replyTarget = message.reply_to_message_id
              ? messages.find((candidate) => candidate.id === message.reply_to_message_id)
              : null;
            return (
              <article
                className={`message-row${isOwnMessage ? " sent" : " received"}${message.pinned_at ? " pinned" : ""}${highlightedMessageId === message.id ? " message-pin-highlighted" : ""}${editingMessageId === message.id ? " message-editing" : ""}`}
                id={`team-message-${message.id}`}
                key={message.id}
              >
                <div className={`message-bubble-wrap${isOwnMessage ? " sent" : ""}`}>
                  {message.pinned_at && <span className="shared-message-pinned-label">{t("Pinned")}</span>}
                  <div className={`message-bubble${isOwnMessage ? " sent" : " received"}${message.pinned_at ? " pinned" : ""}${editingMessageId === message.id || openActionsId === message.id ? " actions-visible" : ""}`}>
                    {editingMessageId !== message.id && (
                      <button
                        aria-expanded={openActionsId === message.id}
                        aria-haspopup="menu"
                        aria-label={t("Message actions")}
                        className="message-actions-trigger"
                        data-message-actions-trigger={message.id}
                        onClick={() => {
                          setConfirmDeleteId(null);
                          setOpenMessageInfoId(null);
                          setOpenActionsId((current) => current === message.id ? null : message.id);
                        }}
                        type="button"
                      >
                        <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="14"><path d="m7 10 5 5 5-5" /></svg>
                      </button>
                    )}
                    <div className="message-bubble-content">
                      {message.reply_to_message_id && (
                        <div className="message-reply-quote">
                          <strong>{t("Reply")}</strong>
                          <span>{replyTarget?.content ?? "Original message unavailable"}</span>
                        </div>
                      )}
                      {message.forwarded_from_message_id && (
                        <span className="message-forwarded-label"><ActionIcon name="forward" />{t("Forwarded message")}</span>
                      )}
                      <div className="message-bubble-text">
                        <p>{message.content}</p>
                        <span className="message-bubble-footer">
                          {message.pinned_at && (
                            <span aria-hidden="true" className="message-pinned-indicator">
                              <svg aria-hidden="true" fill="none" height={11} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width={11}><path d="M12 17v5M8 3h8l-1 7 3 3H6l3-3-1-7Z" /></svg>
                            </span>
                          )}
                          <time dateTime={message.created_at}>{new Intl.DateTimeFormat(localeTag, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(message.created_at))}</time>
                          {(message.edited_at || editedMessageIds.has(message.id)) && <small className="message-edited-label">{t("(edited)")}</small>}
                          <span aria-label={t(showBlueReceipt ? "Read" : "Sent")} aria-hidden="true" className={`message-read-receipt${showBlueReceipt ? " read" : ""}`}>
                            <svg aria-hidden="true" fill="none" height={11} viewBox="0 0 16 11" width={16}>
                              <path d="M1.5 6.2 4.3 9 10.2 2" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" />
                              <path d="M6.2 7.5 7.8 9 14.5 2" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" />
                            </svg>
                          </span>
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              </article>
            );
          }) : <p className="messages-chat-empty">{t("No messages yet. Send the first message.")}</p>}
        </div>
        {openActionsMessage && typeof document !== "undefined" && (() => {
          const isOwnOpenMessage = openActionsMessage.sender_role
            ? currentRole === "accountant"
              ? openActionsMessage.sender_role !== "manager" && (openActionsMessage.sender_id === currentUserId || openActionsMessage.sender_role === "accountant")
              : openActionsMessage.sender_id === currentUserId && openActionsMessage.sender_role === currentRole
            : openActionsMessage.sender_id === currentUserId;
          const openReadBy = openActionsMessage.read_by.filter((name) => name !== openActionsMessage.sender_name);
          const isOpenMessageRead = typeof openActionsMessage.is_read === "boolean"
            ? openActionsMessage.is_read
            : openReadBy.length > 0;
          const infoTimeLabel = new Intl.DateTimeFormat(localeTag, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(openActionsMessage.created_at));
          const infoDateLabel = new Intl.DateTimeFormat(localeTag, { dateStyle: "medium" }).format(new Date(openActionsMessage.created_at));
          return createPortal(
            <div
              className="team-message-actions-menu"
              ref={actionsMenuRef}
              role="menu"
              style={{
                top: actionsMenuPosition?.top ?? 8,
                left: actionsMenuPosition?.left ?? 8,
                visibility: actionsMenuPosition ? "visible" : "hidden",
              }}
            >
              <button onClick={() => setOpenMessageInfoId((current) => current === openActionsMessage.id ? null : openActionsMessage.id)} role="menuitem" type="button">
                <ActionIcon name="info" />
                <span>{t("Message info")}</span>
              </button>
              {openMessageInfoId === openActionsMessage.id && (
                <div className="message-info-details">
                  <div className="message-info-datetime">
                    <time className="message-info-date" dateTime={openActionsMessage.created_at}>{infoDateLabel}</time>
                    <time className="message-info-time" dateTime={openActionsMessage.created_at}>{infoTimeLabel}</time>
                  </div>
                  <div className={`message-info-status${isOpenMessageRead ? " read" : ""}`}>
                    <span aria-hidden="true" className={`message-read-receipt${isOpenMessageRead ? " read" : ""}`}>
                      <svg aria-hidden="true" fill="none" height={11} viewBox="0 0 16 11" width={16}>
                        <path d="M1.5 6.2 4.3 9 10.2 2" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" />
                        <path d="M6.2 7.5 7.8 9 14.5 2" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" />
                      </svg>
                    </span>
                    <span>{t(isOpenMessageRead ? "Read" : "Not read yet")}</span>
                  </div>
                </div>
              )}
              <button
                onClick={() => {
                  setReplyingToMessageId(openActionsMessage.id);
                  setEditingMessageId(null);
                  setOpenActionsId(null);
                  composerRef.current?.focus();
                }}
                role="menuitem"
                type="button"
              >
                <ActionIcon name="reply" /><span>{t("Reply")}</span>
              </button>
              {isOwnOpenMessage && (
                <button onClick={() => { startEditingMessage(openActionsMessage); setOpenActionsId(null); }} role="menuitem" type="button">
                  <ActionIcon name="edit" /><span>{t("Edit")}</span>
                </button>
              )}
              <button
                onClick={() => {
                  setOpenActionsId(null);
                  if (onForwardMessage) {
                    void onForwardMessage(openActionsMessage).then(() => showToast("Forwarded"));
                  } else {
                    onMessageDraftChange(openActionsMessage.content);
                    composerRef.current?.focus();
                  }
                }}
                role="menuitem"
                type="button"
              >
                <ActionIcon name="forward" /><span>{t("Forward")}</span>
              </button>
              <button
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(openActionsMessage.content);
                    showToast("Copied");
                  } finally {
                    setOpenActionsId(null);
                  }
                }}
                role="menuitem"
                type="button"
              >
                <ActionIcon name="copy" /><span>{t("Copy")}</span>
              </button>
              <button
                onClick={() => {
                  const nextPinned = !openActionsMessage.pinned_at;
                  setOpenActionsId(null);
                  if (nextPinned) setActivePinnedMessageId(openActionsMessage.id);
                  void onTogglePin?.(openActionsMessage.id, nextPinned).then(() => {
                    showToast(nextPinned ? "Pinned" : "Unpinned");
                  });
                }}
                role="menuitem"
                type="button"
              >
                <ActionIcon name="pin" /><span>{t(openActionsMessage.pinned_at ? "Unpin" : "Pin")}</span>
              </button>
              {isOwnOpenMessage && (
                confirmDeleteId === openActionsMessage.id ? (
                  <div className="team-message-delete-confirm" role="group">
                    <span>{t("Delete this message?")}</span>
                    <button onClick={() => setConfirmDeleteId(null)} type="button">{t("Cancel")}</button>
                    <button
                      className="danger"
                      onClick={() => {
                        void onDeleteMessage?.(openActionsMessage.id);
                        setConfirmDeleteId(null);
                        setOpenActionsId(null);
                      }}
                      type="button"
                    >
                      {t("Delete")}
                    </button>
                  </div>
                ) : (
                  <button className="danger" onClick={() => setConfirmDeleteId(openActionsMessage.id)} role="menuitem" type="button">
                    <ActionIcon name="delete" /><span>{t("Delete")}</span>
                  </button>
                )
              )}
            </div>,
            document.body,
          );
        })()}
        {replyingToMessage && (
          <div className="message-reply-preview">
            <span><strong>{t("Replying to")}</strong><span>{replyingToMessage.content}</span></span>
            <button aria-label={t("Close")} onClick={() => setReplyingToMessageId(null)} type="button">×</button>
          </div>
        )}
        {messageBeingEdited && (
          <div className="message-editing-bar" role="status">
            <strong>{t("Editing message")}</strong>
            <span>{messageBeingEdited.content}</span>
            <button aria-label={t("Cancel editing")} onClick={cancelEditingMessage} title={t("Cancel editing")} type="button">×</button>
          </div>
        )}
        {editError && <p className="messages-error" role="alert">{t(editError)}</p>}
        <div
          aria-live="polite"
          style={{
            minHeight: "20px",
            lineHeight: "20px",
            padding: "0 16px",
            fontSize: "12px",
            color: "#6b7280",
            fontStyle: "italic",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {typingSenderName ? `${typingSenderName} ${t("is typing...")}` : ""}
        </div>
        <form className="messages-composer" onSubmit={(event) => void handleSubmit(event)}>
          <textarea
            aria-label={t(editingMessageId ? "Edit message" : "Write a message")}
            maxLength={4000}
            onChange={(event) => onMessageDraftChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
                return;
              }
              if (event.key === "Escape") {
                if (editingMessageId) cancelEditingMessage();
                else if (replyingToMessageId) setReplyingToMessageId(null);
              }
            }}
            placeholder={t(editingMessageId ? "Edit message..." : "Write a message...")}
            ref={composerRef}
            value={messageDraft}
          />
          <button disabled={sending || !messageDraft.trim()} type="submit">
            {t(editingMessageId ? "Save" : "Send")}
            <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeWidth="1.8" viewBox="0 0 24 24" width="15">
              {editingMessageId ? <path d="m5 12 4 4L19 6" /> : <path d="m9 18 6-6-6-6" />}
            </svg>
          </button>
        </form>
      </section>
      {toastMessage && <div className="messages-toast" role="status">{t(toastMessage)}</div>}
    </section>
  );
}
