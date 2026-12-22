"use client";

import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";

export type AccountantConversationMessage = {
  id: string;
  sender_id: string;
  sender_name: string;
  content: string;
  created_at: string;
  read_by: string[];
  read_by_ids: string[];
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

export default function AccountantMessagesView({
  currentUserId,
  managerName,
  messages,
  onSend,
  onEditMessage,
  messageDraft,
  onMessageDraftChange,
  sending,
  workspaceName,
}: {
  currentUserId: string;
  managerName: string;
  messages: AccountantConversationMessage[];
  onSend: (event: FormEvent<HTMLFormElement>) => void;
  onEditMessage: (messageId: string, content: string) => Promise<void>;
  messageDraft: string;
  onMessageDraftChange: (value: string) => void;
  sending: boolean;
  workspaceName: string;
}) {
  const [search, setSearch] = useState("");
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editedMessageIds, setEditedMessageIds] = useState<Set<string>>(() => new Set());
  const [editError, setEditError] = useState("");
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const lastMessage = messages[messages.length - 1];
  const managerInitials = managerName.trim().split(/\s+/).length > 1
    ? managerName.trim().split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase()
    : managerName.slice(0, 2).toUpperCase();
  const conversationMatches = `${managerName} ${workspaceName}`.toLowerCase().includes(search.trim().toLowerCase());
  const messageBeingEdited = messages.find((message) => message.id === editingMessageId) ?? null;

  useEffect(() => {
    if (editingMessageId) composerRef.current?.focus();
  }, [editingMessageId]);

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
        <div aria-live="polite" className="messages-chat-history">
          {messages.length > 0 ? messages.map((message) => {
            const isOwnMessage = message.sender_id === currentUserId;
            const readBy = message.read_by.filter((name) => name !== message.sender_name);
            return (
              <article className={`message-row${isOwnMessage ? " sent" : " received"}${editingMessageId === message.id ? " message-editing" : ""}`} id={`team-message-${message.id}`} key={message.id}>
                <div className={`message-bubble-wrap${isOwnMessage ? " sent" : ""}`}>
                  <div className={`message-bubble${isOwnMessage ? " sent" : " received"}${editingMessageId === message.id ? " actions-visible" : ""}`}>
                    {isOwnMessage && editingMessageId !== message.id && (
                      <button
                        aria-label="Edit message"
                        className="message-actions-trigger"
                        onClick={() => startEditingMessage(message)}
                        title="Edit message"
                        type="button"
                      >
                        <svg aria-hidden="true" fill="none" height="13" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="13"><path d="m15 5 4 4M4 20l4.3-.9L19 8.4a2.1 2.1 0 0 0-3-3L5.3 16.1 4 20Z" /></svg>
                      </button>
                    )}
                    <div className="message-bubble-content"><p>{message.content}</p></div>
                    <div className="message-bubble-footer">
                      <time dateTime={message.created_at}>{new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(message.created_at))}</time>
                      {(message.edited_at || editedMessageIds.has(message.id)) && <small className="message-edited-label">(edited)</small>}
                      {isOwnMessage && <small className="message-read-status">{readBy.length ? "Read" : "Not read"} <span aria-hidden="true">✓✓</span></small>}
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
