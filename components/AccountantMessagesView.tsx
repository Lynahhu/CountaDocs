"use client";

import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";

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
  edited_at?: string | null;
};

function formatConversationTime(value: string) {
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
  return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(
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
    <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="16">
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
  onTogglePin,
  onDeleteMessage,
  messageDraft,
  onMessageDraftChange,
  sending,
  workspaceName,
}: {
  currentUserId: string;
  currentRole?: "manager" | "accountant";
  managerName: string;
  messages: AccountantConversationMessage[];
  onSend: (event: FormEvent<HTMLFormElement>) => void;
  onEditMessage: (messageId: string, content: string) => Promise<void>;
  onTogglePin?: (messageId: string, pinned: boolean) => Promise<void>;
  onDeleteMessage?: (messageId: string) => Promise<void>;
  messageDraft: string;
  onMessageDraftChange: (value: string) => void;
  sending: boolean;
  workspaceName: string;
}) {
  const [search, setSearch] = useState("");
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [openActionsId, setOpenActionsId] = useState<string | null>(null);
  const [openMessageInfoId, setOpenMessageInfoId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [actionsMenuPosition, setActionsMenuPosition] = useState<{ top: number; left: number } | null>(null);
  const actionsMenuRef = useRef<HTMLDivElement>(null);
  const [editedMessageIds, setEditedMessageIds] = useState<Set<string>>(() => new Set());
  const [editError, setEditError] = useState("");
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  const lastMessage = messages[messages.length - 1];
  const managerInitials = managerName.trim().split(/\s+/).length > 1
    ? managerName.trim().split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase()
    : managerName.slice(0, 2).toUpperCase();
  const conversationMatches = `${managerName} ${workspaceName}`.toLowerCase().includes(search.trim().toLowerCase());
  const messageBeingEdited = messages.find((message) => message.id === editingMessageId) ?? null;

  useEffect(() => {
    if (editingMessageId) composerRef.current?.focus();
  }, [editingMessageId]);

  useEffect(() => {
    if (!openActionsId) return;
    const frame = window.requestAnimationFrame(() => {
      const trigger = document.querySelector<HTMLElement>(`[data-message-actions-trigger="${openActionsId}"]`);
      const bubble = trigger?.closest(".message-bubble")?.getBoundingClientRect();
      const menu = actionsMenuRef.current;
      if (!bubble || !menu) return;
      const width = menu.offsetWidth;
      const height = menu.offsetHeight;
      const sent = trigger?.closest(".message-row.sent");
      const left = sent ? bubble.right - width : bubble.left;
      setActionsMenuPosition({
        top: Math.max(8, bubble.top - height + 3),
        left: Math.max(8, Math.min(window.innerWidth - width - 8, left)),
      });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [openActionsId]);

  useEffect(() => {
    if (!openActionsId) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (target instanceof Element
        && (target.closest(".team-message-actions-menu") || target.closest(".message-actions-trigger"))) {
        return;
      }
      setOpenActionsId(null);
      setOpenMessageInfoId(null);
      setConfirmDeleteId(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpenActionsId(null);
      setOpenMessageInfoId(null);
      setConfirmDeleteId(null);
    };
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [openActionsId]);

  useEffect(() => {
    const history = historyRef.current;
    if (!history) return;
    history.scrollTop = history.scrollHeight;
  }, [messages.length]);

  function startEditingMessage(message: AccountantConversationMessage) {
    setEditingMessageId(message.id);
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
      onSend(event);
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
    <section aria-label="Manager conversation" className="messages-workspace">
      <aside className="messages-sidebar">
        <div className="messages-sidebar-heading">
          <h2>Manager conversation</h2>
          <span>1</span>
        </div>
        <label className="messages-search">
          <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeWidth="1.8" viewBox="0 0 24 24" width="16"><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 4.5 4.5" /></svg>
          <input aria-label="Search conversations" onChange={(event) => setSearch(event.target.value)} placeholder="Search conversations..." type="search" value={search} />
        </label>
        <div className="messages-conversation-list">
          {conversationMatches ? (
            <button aria-current="true" className="messages-conversation selected" onClick={() => setSearch("")} type="button">
              <span className="messages-avatar avatar-teal">{managerInitials}</span>
              <span className="messages-conversation-copy">
                <span className="messages-conversation-title">
                  <strong>{managerName}</strong>
                  {lastMessage && <time dateTime={lastMessage.created_at}>{formatConversationTime(lastMessage.created_at)}</time>}
                </span>
                <span className="messages-conversation-preview">{lastMessage?.content ?? "No messages yet. Send the first message."}</span>
              </span>
            </button>
          ) : <p className="messages-list-empty">No conversations match your search.</p>}
        </div>
      </aside>
      <section aria-label={managerName} className="messages-chat">
        <header className="messages-chat-header">
          <span className="messages-avatar avatar-teal">{managerInitials}</span>
          <div><strong>{managerName}</strong></div>
        </header>
        <div aria-live="polite" className="messages-chat-history" ref={historyRef}>
          {messages.some((message) => message.pinned_at) && (
            <div className="shared-pinned-strip" aria-label="Pinned messages">
              {messages.filter((message) => message.pinned_at).sort((a, b) => Date.parse(a.pinned_at ?? "") - Date.parse(b.pinned_at ?? "")).slice(0, 3).map((message) => (
                <button key={message.id} onClick={() => document.getElementById(`team-message-${message.id}`)?.scrollIntoView({ behavior: "smooth", block: "center" })} type="button">
                  <span>PINNED</span>
                  <strong>{message.content}</strong>
                </button>
              ))}
            </div>
          )}
          {messages.length > 0 ? messages.map((message) => {
            const isOwnMessage = message.sender_role
              ? currentRole === "accountant"
                ? message.sender_role !== "manager" && (message.sender_id === currentUserId || message.sender_role === "accountant")
                : message.sender_id === currentUserId && message.sender_role === currentRole
              : message.sender_id === currentUserId;
            const readBy = message.read_by.filter((name) => name !== message.sender_name);
            const isMessageRead = typeof message.is_read === "boolean" ? message.is_read : readBy.length > 0;
            const showBlueReceipt = isOwnMessage ? isMessageRead : true;
            return (
              <article className={`message-row${isOwnMessage ? " sent" : " received"}${editingMessageId === message.id ? " message-editing" : ""}`} id={`team-message-${message.id}`} key={message.id}>
                <div className={`message-bubble-wrap${isOwnMessage ? " sent" : ""}`}>
                  {message.pinned_at && <span className="shared-message-pinned-label">Pinned</span>}
                  <div className={`message-bubble${isOwnMessage ? " sent" : " received"}${editingMessageId === message.id ? " actions-visible" : ""}`}>
                    {editingMessageId !== message.id && (
                      <button
                        aria-expanded={openActionsId === message.id}
                        aria-haspopup="menu"
                        aria-label="Message actions"
                        className="message-actions-trigger"
                        data-message-actions-trigger={message.id}
                        onClick={(event) => {
                          const bubbleRect = event.currentTarget.closest(".message-bubble")?.getBoundingClientRect();
                          if (!bubbleRect) return;
                          const menuWidth = 145;
                          const left = isOwnMessage ? bubbleRect.right - menuWidth : bubbleRect.left;
                          const nextOpen = openActionsId === message.id ? null : message.id;
                          setActionsMenuPosition(nextOpen ? { top: Math.max(8, bubbleRect.top - 227), left: Math.max(8, Math.min(window.innerWidth - menuWidth - 8, left)) } : null);
                          setOpenActionsId(nextOpen);
                        }}
                        type="button"
                      >
                        <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="14"><path d="m7 10 5 5 5-5" /></svg>
                      </button>
                    )}
                    {openActionsId === message.id && (
                      <div
                        className="team-message-actions-menu"
                        role="menu"
                        ref={actionsMenuRef}
                        style={{
                          top: actionsMenuPosition?.top ?? 8,
                          left: actionsMenuPosition?.left ?? 8,
                          visibility: actionsMenuPosition ? "visible" : "hidden",
                        }}
                      >
                        <button onClick={() => setOpenMessageInfoId((current) => current === message.id ? null : message.id)} role="menuitem" type="button">
                          <ActionIcon name="info" />
                          <span>Message info</span>
                        </button>
                        {openMessageInfoId === message.id && (
                          <div className="message-info-details">
                            <span>Sent at <time dateTime={message.created_at}>{new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(message.created_at))}</time></span>
                            <span>Status <time>{isMessageRead ? "Read" : "Delivered"}</time></span>
                          </div>
                        )}
                        {isOwnMessage && (
                          <button onClick={() => { startEditingMessage(message); setOpenActionsId(null); }} role="menuitem" type="button"><ActionIcon name="edit" /><span>Edit</span></button>
                        )}
                        <button onClick={() => { onMessageDraftChange(`Reply: ${message.content}\n`); setOpenActionsId(null); composerRef.current?.focus(); }} role="menuitem" type="button"><ActionIcon name="reply" /><span>Reply</span></button>
                        <button onClick={() => { onMessageDraftChange(`Forwarded: ${message.content}\n`); setOpenActionsId(null); composerRef.current?.focus(); }} role="menuitem" type="button"><ActionIcon name="forward" /><span>Forward</span></button>
                        <button onClick={() => {
                          void onTogglePin?.(message.id, !message.pinned_at);
                          setOpenActionsId(null);
                        }} role="menuitem" type="button"><ActionIcon name="pin" /><span>{message.pinned_at ? "Unpin" : "Pin"}</span></button>
                        <button onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(message.content);
                          } finally {
                            setOpenActionsId(null);
                          }
                        }} role="menuitem" type="button"><ActionIcon name="copy" /><span>Copy</span></button>
                        {isOwnMessage && (
                          confirmDeleteId === message.id ? (
                            <div className="team-message-delete-confirm" role="group">
                              <span>Delete this message?</span>
                              <button onClick={() => setConfirmDeleteId(null)} type="button">Cancel</button>
                              <button className="danger" onClick={() => {
                                void onDeleteMessage?.(message.id);
                                setConfirmDeleteId(null);
                                setOpenActionsId(null);
                              }} type="button">Delete</button>
                            </div>
                          ) : (
                            <button className="danger" onClick={() => setConfirmDeleteId(message.id)} role="menuitem" type="button"><ActionIcon name="delete" /><span>Delete</span></button>
                          )
                        )}
                      </div>
                    )}
                    <div className="message-bubble-content">
                      <div className="message-bubble-text">
                        <p>{message.content}</p>
                        <span className="message-bubble-footer">
                          <time dateTime={message.created_at}>{new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(message.created_at))}</time>
                          {(message.edited_at || editedMessageIds.has(message.id)) && <small className="message-edited-label">(edited)</small>}
                          <span aria-label={showBlueReceipt ? "Read" : "Sent"} aria-hidden="true" className={`message-read-receipt${showBlueReceipt ? " read" : ""}`}>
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
          }) : <p className="messages-chat-empty">No messages yet. Send the first message.</p>}
        </div>
        {messageBeingEdited && (
          <div className="message-editing-bar" role="status">
            <strong>Editing message</strong>
            <span>{messageBeingEdited.content}</span>
            <button aria-label="Cancel editing" onClick={cancelEditingMessage} title="Cancel editing" type="button">×</button>
          </div>
        )}
        {editError && <p className="messages-error" role="alert">{editError}</p>}
        <form className="messages-composer" onSubmit={(event) => void handleSubmit(event)}>
          <textarea
            aria-label={editingMessageId ? "Edit message" : "Write a message"}
            maxLength={4000}
            onChange={(event) => onMessageDraftChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
                return;
              }
              if (event.key === "Escape" && editingMessageId) cancelEditingMessage();
            }}
            placeholder={editingMessageId ? "Edit message..." : "Write a message..."}
            ref={composerRef}
            value={messageDraft}
          />
          <button disabled={sending || !messageDraft.trim()} type="submit">
            {editingMessageId ? "Save" : "Send"}
            <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeWidth="1.8" viewBox="0 0 24 24" width="15">
              {editingMessageId ? <path d="m5 12 4 4L19 6" /> : <path d="m9 18 6-6-6-6" />}
            </svg>
          </button>
        </form>
      </section>
    </section>
  );
}
