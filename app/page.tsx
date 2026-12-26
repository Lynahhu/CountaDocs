"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { FormEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { getCountries, getCountryCallingCode, parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";
import type { Session, User } from "@supabase/supabase-js";
import DeadlineTimerPreview from "@/components/DeadlineTimerPreview";
import WorkspaceTeam from "@/components/WorkspaceTeam";
import {
  getServerManagedAccessToken,
  getSupabaseClient,
  restoreServerManagedSession,
  setServerManagedSession,
} from "@/lib/supabase";
import {
  getSubscriptionAmountEur,
  getSubscriptionAmountUsd,
  STARTER_TRIAL_DURATION_MS,
  SUBSCRIPTION_PLAN_PRICES_DZD,
  type SubscriptionBillingCycle,
  type SubscriptionPlanId,
} from "@/lib/subscription-plans";
import {
  createDocumentTypeValue,
  defaultDocumentTypes,
  documentTypeColors,
  parseDocumentTypeOptions,
} from "@/lib/document-types";
import type { DocumentTypeOption } from "@/lib/document-types";
import { saveLocalePreference, useLocale } from "@/lib/locale";
import type { Locale } from "@/lib/locale";

type RequestStatus = "Awaiting client action" | "Nudge sent" | "Documents submitted" | "Deadline set" | "Overdue";
type Screen = "landing" | "role-selection" | "plans" | "checkout" | "auth" | "restoring" | "app";
type PersistedScreen = Exclude<Screen, "restoring">;
type BillingCycle = SubscriptionBillingCycle;
type DisplayCurrency = "DZD" | "USD" | "EUR";
type Greeting = "Good morning" | "Good afternoon" | "Good evening";
type PlanId = SubscriptionPlanId;
type DemoPlanPreview = { plan: PlanId; expiresAt: string | null };
const otpResendCooldownSeconds = 60;
const otpStateStorageKey = "countadocs-auth-otp-state";
const accountantAuthHandoffKey = "countadocs-accountant-auth-complete";
type AuthWorkspace = { managerId?: unknown; role?: unknown };

function createDemoPlanPreview(plan: PlanId): DemoPlanPreview {
  const startedAt = Date.now();
  return {
    plan,
    expiresAt: plan === "starter"
      ? new Date(startedAt + STARTER_TRIAL_DURATION_MS).toISOString()
      : null,
  };
}

function clearStoredAccountantWorkspace() {
  try {
    window.sessionStorage.removeItem("accountant-workspace-active");
    window.sessionStorage.removeItem("accountant-workspace-id");
    window.localStorage.removeItem("accountant-workspace-active");
    window.localStorage.removeItem("accountant-workspace-id");
  } catch (error: unknown) {
    console.warn("Could not clear the previous accountant workspace selection.", error);
  }
}

function getAccountantPostAuthPath(workspaces: AuthWorkspace[], invite: string, requireJoin = false) {
  if (invite) return `/accountant?join=1&invite=${encodeURIComponent(invite)}`;
  if (requireJoin) return "/accountant?join=1";

  const accountantWorkspaceIds = Array.from(new Set(
    workspaces.flatMap((workspace) =>
      workspace.role === "accountant" && typeof workspace.managerId === "string"
        ? [workspace.managerId]
        : []
    ),
  ));
  let activeWorkspaceId = "";
  let hasActiveWorkspace = false;
  try {
    activeWorkspaceId = window.sessionStorage.getItem("accountant-workspace-id")
      || window.localStorage.getItem("accountant-workspace-id")
      || "";
    hasActiveWorkspace = window.sessionStorage.getItem("accountant-workspace-active") === "1"
      || window.localStorage.getItem("accountant-workspace-active") === "1";
  } catch (error: unknown) {
    console.warn("Could not restore the previous accountant workspace selection.", error);
  }
  if (hasActiveWorkspace && accountantWorkspaceIds.includes(activeWorkspaceId)) {
    return `/accountant?workspaceId=${encodeURIComponent(activeWorkspaceId)}`;
  }
  if (accountantWorkspaceIds.length > 1) return "/accountant?switcher=1";
  if (accountantWorkspaceIds.length === 1) {
    return `/accountant?workspaceId=${encodeURIComponent(accountantWorkspaceIds[0])}`;
  }
  return "/accountant?join=1";
}

type DocumentRequest = {
  id: string;
  clientId: string;
  client: string;
  service: string;
  progress: number;
  status: RequestStatus;
  detail?: string;
  deadlineAt?: string | null;
  deadlineNotificationError?: string | null;
};
type DocumentCategory = string;
type ClientDocument = {
  id: string;
  clientId: string | null;
  uploadedBy: string;
  uploadedByName?: string;
  storagePath: string;
  signedUrl?: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  category: DocumentCategory;
  createdAt: string;
  source?: "client" | "accountant";
};
type DocumentShareDraft = {
  documentId: string;
  source: "client" | "accountant";
  fileName: string;
  label: string;
  uploadedByName: string;
  fileType: string;
  url: string;
  linkError: string;
};
type EmailProvider = "gmail" | "outlook" | "yahoo" | "zoho";

const emailProviderStorageKey = "countadocs_email_provider";
const emailProviderOptions: Array<{ id: EmailProvider; label: string }> = [
  { id: "gmail", label: "Gmail" },
  { id: "outlook", label: "Outlook" },
  { id: "yahoo", label: "Yahoo" },
  { id: "zoho", label: "Zoho" },
];

function isEmailProvider(value: string | null): value is EmailProvider {
  return value === "gmail" || value === "outlook" || value === "yahoo" || value === "zoho";
}

function EmailProviderIcon({ provider }: { provider: EmailProvider }) {
  if (provider === "gmail") {
    return (
      <span aria-hidden="true" className="email-provider-logo gmail">
        <Image
          alt=""
          className="email-provider-gmail-image"
          height={19}
          src="/gmail-mark.png"
          unoptimized
          width={34}
        />
      </span>
    );
  }
  if (provider === "outlook") {
    return (
      <span aria-hidden="true" className="email-provider-logo outlook">
        <Image
          alt=""
          className="email-provider-outlook-image"
          height={21}
          src="/outlook-mail-icon.png"
          unoptimized
          width={21}
        />
      </span>
    );
  }
  if (provider === "yahoo") {
    return (
      <Image
        alt=""
        aria-hidden="true"
        className="email-provider-logo yahoo"
        height={14}
        src="/yahoo-mail-icon.png"
        unoptimized
        width={14}
      />
    );
  }
  return (
    <svg aria-hidden="true" className="email-provider-logo zoho" fill="none" preserveAspectRatio="xMidYMid meet" viewBox="0.5 0 23 24">
      <path
        d="M1.5 12.9V9.1c0-.7.3-1.3.8-1.7L10.9 1a1.8 1.8 0 0 1 2.2 0l8.6 6.4c.5.4.8 1 .8 1.7v12.1c0 1-.8 1.8-1.8 1.8H3.3c-1 0-1.8-.8-1.8-1.8v-5.3"
        stroke="#2873b7"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.5"
      />
      <path
        d="m1.5 12.9 9.7 5.9c.5.3 1.1.3 1.6 0l7.1-4.1"
        stroke="#2873b7"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.5"
      />
      <path
        d="M5 12.3v-.8c0-1 .8-1.8 1.8-1.8h10.4c1 0 1.8.8 1.8 1.8v2.8"
        stroke="#f9b51b"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.5"
      />
    </svg>
  );
}
// Shape of a row coming from the database. `category` is optional because
// older databases don't have that column yet (fallback query omits it).
type StoredClientDocument = {
  id: string;
  client_id: string | number;
  uploaded_by: string;
  storage_path: string;
  file_name: string;
  mime_type: string;
  size_bytes: number | string;
  category?: string | null;
  created_at: string;
};
type StoredAccountantDocument = {
  id: string;
  accountant_id: string;
  accountant_name: string;
  manager_id: string;
  client_id: string | null;
  request_id: string | null;
  submission_status: string;
  document_type: string;
  storage_path: string;
  file_name: string;
  mime_type: string;
  size_bytes: number | string;
  created_at: string;
  signed_url: string;
};
type Client = {
  id: string | null;
  name: string;
  company: string;
  email: string;
  phone: string;
  documentSet: string;
  requests: number;
  deadlineAt: string | null;
  deadlineNotificationStatus: string | null;
  deadlineNotificationError: string | null;
  color: string;
};
type AccountantRequestSummary = {
  id: string;
  accountant_id: string;
  client_id: number | null;
  document_type: string;
  label: string;
  status: string;
  deadline_at: string | null;
  submitted_at: string | null;
};
type StoredClientRow = {
  id: string;
  name: string;
  company_name: string;
  email: string;
  phone: string;
  document_set: string;
  requests: number;
  deadline_at: string | null;
  deadline_notification_status: string | null;
  deadline_notification_last_error: string | null;
};

function isStoredClientRow(value: unknown): value is StoredClientRow {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === "string"
    && typeof row.name === "string"
    && typeof row.company_name === "string"
    && typeof row.email === "string"
    && typeof row.phone === "string"
    && typeof row.document_set === "string"
    && typeof row.requests === "number"
    && (typeof row.deadline_at === "string" || row.deadline_at === null)
    && (typeof row.deadline_notification_status === "string" || row.deadline_notification_status === null)
    && (typeof row.deadline_notification_last_error === "string" || row.deadline_notification_last_error === null);
}

function getApiErrorMessage(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const result = value as Record<string, unknown>;
  if (typeof result.error === "string") return result.error;
  if (result.error && typeof result.error === "object" && !Array.isArray(result.error)) {
    const error = result.error as Record<string, unknown>;
    if (typeof error.message === "string") return error.message;
  }
  return typeof result.message === "string" ? result.message : null;
}

type NotificationItem = {
  id: string;
  clientId: string;
  documentId: string | null;
  clientName: string;
  clientCompany: string;
  title: string;
  body: string;
  createdAt: string;
  read: boolean;
  workspaceNotificationId?: string;
  relatedMessageId?: string | null;
  relatedFileId?: string | null;
};
type WorkspaceNotification = {
  id: string;
  title: string;
  message: string;
  type: "message" | "nudge" | "file";
  related_message_id: string | null;
  related_file_id: string | null;
  is_read: boolean;
  created_at: string;
};
type ClientMessage = {
  id: string;
  clientId: string;
  senderId: string;
  senderRole: "manager" | "accountant" | "client";
  body: string;
  createdAt: string;
  managerReadAt: string | null;
  clientReadAt: string | null;
  replyToMessageId: string | null;
  forwardedFromMessageId: string | null;
  pinnedAt: string | null;
};
type ConversationSystemEvent = {
  id: string;
  conversationId: string;
  clientId: string;
  messageId: string;
  eventType: "message_pinned";
  actorId: string;
  actorRole: "manager" | "client";
  actorName: string;
  createdAt: string;
};
type StoredConversationSystemEvent = {
  id: string;
  conversation_id: string;
  client_id: string | number;
  message_id: string;
  event_type: "message_pinned";
  actor_id: string;
  actor_role: "manager" | "client";
  actor_name: string;
  created_at: string;
};
type ConversationTimelineEntry =
  | { kind: "message"; id: string; createdAt: string; message: ClientMessage }
  | { kind: "system-event"; id: string; createdAt: string; event: ConversationSystemEvent };
type StoredClientMessage = {
  id: string;
  conversation_id?: string;
  client_id: string | number;
  sender_id: string;
  sender_role: "manager" | "accountant" | "client";
  body: string;
  content?: string;
  created_at: string;
  manager_read_at: string | null;
  client_read_at: string | null;
  reply_to_message_id: string | null;
  forwarded_from_message_id: string | null;
  pinned_at: string | null;
};
type View = "Dashboard" | "Clients" | "Messages" | "Documents" | "Document Types" | "Manage Accountants" | "Settings";
type WorkspaceUiState = {
  view: View;
  search: string;
  selectedClientId: string | null;
  messageSearch: string;
  selectedMessageClientId: string | null;
  documentSearch: string;
  documentCategory: string;
  documentClientId: string | null;
  selectedDocumentId: string | null;
  clientFilter: string;
  scrollY: number;
  messageScrollTop: number;
};

const workspaceUiStateStorageKey = "countadocs-workspace-ui-state";
const pageScreenStorageKey = "countadocs-page-screen";
const workspaceViews = new Set<string>([
  "Dashboard",
  "Clients",
  "Messages",
  "Documents",
  "Document Types",
  "Manage Accountants",
  "Settings",
]);
const workspaceViewSlugs: Record<View, string> = {
  Dashboard: "dashboard",
  Clients: "clients",
  Messages: "messages",
  Documents: "documents",
  "Document Types": "document-types",
  "Manage Accountants": "manage-accountants",
  Settings: "settings",
};
const workspaceViewBySlug = new Map(
  Object.entries(workspaceViewSlugs).map(([view, slug]) => [slug, view as View]),
);

function readWorkspaceViewFromUrl(savedView: View): View {
  if (typeof window === "undefined") return savedView;
  const slug = new URLSearchParams(window.location.search).get("view");
  return (slug && workspaceViewBySlug.get(slug)) || savedView;
}
const persistedScreens = new Set<string>(["landing", "role-selection", "plans", "checkout", "auth", "app"]);
const messageRequestTimeoutMs = 60_000;

function isWorkspaceView(value: unknown): value is View {
  return typeof value === "string" && workspaceViews.has(value);
}

function isPersistedScreen(value: unknown): value is PersistedScreen {
  return typeof value === "string" && persistedScreens.has(value);
}

function readPersistedScreen(): PersistedScreen | null {
  if (typeof window === "undefined") return null;

  try {
    const screen = window.sessionStorage.getItem(pageScreenStorageKey);
    return isPersistedScreen(screen) ? screen : null;
  } catch (error) {
    console.warn("Could not restore the last page.", error);
    return null;
  }
}

function savePersistedScreen(screen: Screen) {
  if (screen === "restoring") return;

  try {
    window.sessionStorage.setItem(pageScreenStorageKey, screen);
  } catch (error) {
    console.warn("Could not save the current page.", error);
  }
}

function readPersistedOtpState(): { email: string; sent: boolean; cooldown: number } | null {
  if (typeof window === "undefined") return null;
  try {
    const parsed = JSON.parse(window.sessionStorage.getItem(otpStateStorageKey) || "null") as {
      email?: unknown;
      sent?: unknown;
      cooldown?: unknown;
    } | null;
    if (!parsed || typeof parsed.email !== "string" || typeof parsed.sent !== "boolean") return null;
    return {
      email: parsed.email,
      sent: parsed.sent,
      cooldown: typeof parsed.cooldown === "number" && parsed.cooldown >= 0 ? parsed.cooldown : 0,
    };
  } catch {
    return null;
  }
}

function savePersistedOtpState(email: string, sent: boolean, cooldown: number) {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(otpStateStorageKey, JSON.stringify({ email, sent, cooldown }));
  } catch {
    // OTP state is optional; authentication still works without it.
  }
}

function clearPersistedOtpState() {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(otpStateStorageKey);
  } catch {
    // The optional browser state may already be unavailable.
  }
}

const pageScreenListeners = new Set<() => void>();
let transientPageScreen: Screen | null = null;

function getPageScreenSnapshot(): Screen {
  if (typeof window === "undefined") return "landing";
  const search = new URLSearchParams(window.location.search);
  if (search.get("invite")?.trim()) return "auth";
  if (search.get("role") === "accountant") return "auth";
  if (transientPageScreen) return transientPageScreen;
  return readPersistedScreen() ?? (readWorkspaceUiState() ? "app" : "landing");
}

function subscribeToPageScreen(listener: () => void) {
  pageScreenListeners.add(listener);
  return () => pageScreenListeners.delete(listener);
}

function setPageScreen(screen: Screen) {
  transientPageScreen = screen === "restoring" ? "restoring" : null;
  savePersistedScreen(screen);
  pageScreenListeners.forEach((listener) => listener());
}

function readWorkspaceUiState(): WorkspaceUiState | null {
  if (typeof window === "undefined") return null;

  try {
    const serialized = window.sessionStorage.getItem(workspaceUiStateStorageKey);
    if (!serialized) return null;
    const value: unknown = JSON.parse(serialized);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;

    const state = value as Record<string, unknown>;
    if (!isWorkspaceView(state.view)) return null;
    const validText = (input: unknown, maximumLength = 500): input is string =>
      typeof input === "string" && input.length <= maximumLength;
    const validId = (input: unknown): input is string | null =>
      input === null || validText(input, 256);
    const validPosition = (input: unknown): input is number =>
      typeof input === "number" && Number.isFinite(input) && input >= 0;

    return {
      view: state.view,
      search: validText(state.search) ? state.search : "",
      selectedClientId: validId(state.selectedClientId) ? state.selectedClientId : null,
      messageSearch: validText(state.messageSearch) ? state.messageSearch : "",
      selectedMessageClientId: validId(state.selectedMessageClientId) ? state.selectedMessageClientId : null,
      documentSearch: validText(state.documentSearch) ? state.documentSearch : "",
      documentCategory: validText(state.documentCategory, 100) ? state.documentCategory : "all",
      documentClientId: validId(state.documentClientId) ? state.documentClientId : null,
      selectedDocumentId: validId(state.selectedDocumentId) ? state.selectedDocumentId : null,
      clientFilter: validText(state.clientFilter, 100) ? state.clientFilter : "all",
      scrollY: validPosition(state.scrollY) ? state.scrollY : 0,
      messageScrollTop: validPosition(state.messageScrollTop) ? state.messageScrollTop : 0,
    };
  } catch (error) {
    console.warn("Could not restore the last workspace view.", error);
    return null;
  }
}

function saveWorkspaceUiState(state: WorkspaceUiState) {
  try {
    window.sessionStorage.setItem(workspaceUiStateStorageKey, JSON.stringify(state));
  } catch (error) {
    console.warn("Could not save the current workspace view.", error);
  }
}

function clearWorkspaceUiState() {
  try {
    window.sessionStorage.removeItem(workspaceUiStateStorageKey);
  } catch (error) {
    console.warn("Could not clear the saved workspace view.", error);
  }
}

const phoneCountries = getCountries()
  .map((country) => ({ country, callingCode: getCountryCallingCode(country) }))
  .sort((a, b) => b.callingCode.length - a.callingCode.length);

const defaultDocumentTypesByValue = new Map(defaultDocumentTypes.map((item) => [item.value, item]));
const defaultDocumentTypeLabels: Record<string, string> = Object.fromEntries(
  defaultDocumentTypes.map((item) => [item.value, item.label]),
);

function readDocumentTypes(userId: string): DocumentTypeOption[] {
  try {
    const stored = window.localStorage.getItem(`autolyn-document-types-${userId}`);
    if (stored === null) return defaultDocumentTypes;
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return defaultDocumentTypes;
    const valid = parsed
      .filter((item): item is DocumentTypeOption => (
        Boolean(item)
        && typeof item === "object"
        && typeof (item as DocumentTypeOption).value === "string"
        && (item as DocumentTypeOption).value.trim().length > 0
        && typeof (item as DocumentTypeOption).label === "string"
        && (item as DocumentTypeOption).label.trim().length > 0
      ))
      .map((item, index) => {
        const defaults = defaultDocumentTypesByValue.get(item.value);
        return {
          ...item,
          description: typeof item.description === "string" ? item.description : defaults?.description,
          color: item.color ?? defaults?.color ?? documentTypeColors[index % documentTypeColors.length],
        };
      });
    return valid;
  } catch {
    return defaultDocumentTypes;
  }
}

function hasStoredDocumentTypes(userId: string) {
  try {
    return window.localStorage.getItem(`autolyn-document-types-${userId}`) !== null;
  } catch {
    return false;
  }
}

function flagForCountry(country: CountryCode) {
  return String.fromCodePoint(...Array.from(country, (letter) => 127397 + letter.charCodeAt(0)));
}

const clientMessageColumns = "id, client_id, sender_id, sender_role, body, created_at, manager_read_at, client_read_at, reply_to_message_id, forwarded_from_message_id, pinned_at";
const baseClientMessageColumns = "id, client_id, sender_id, sender_role, body, created_at, manager_read_at, client_read_at";

function isStoredClientMessage(value: unknown): value is StoredClientMessage {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === "string"
    && (typeof record.client_id === "string" || typeof record.client_id === "number")
    && typeof record.sender_id === "string"
    && (record.sender_role === "manager" || record.sender_role === "accountant" || record.sender_role === "client")
    && typeof record.body === "string"
    && typeof record.created_at === "string"
    && (typeof record.manager_read_at === "string" || record.manager_read_at === null)
    && (typeof record.client_read_at === "string" || record.client_read_at === null)
    && (record.reply_to_message_id === undefined || typeof record.reply_to_message_id === "string" || record.reply_to_message_id === null)
    && (record.forwarded_from_message_id === undefined || typeof record.forwarded_from_message_id === "string" || record.forwarded_from_message_id === null)
    && (record.pinned_at === undefined || typeof record.pinned_at === "string" || record.pinned_at === null);
}

function messageFromRecord(record: StoredClientMessage): ClientMessage {
  return {
    id: record.id,
    clientId: String(record.client_id),
    senderId: record.sender_id,
    senderRole: record.sender_role,
    body: record.body,
    createdAt: record.created_at,
    managerReadAt: record.manager_read_at,
    clientReadAt: record.client_read_at,
    replyToMessageId: record.reply_to_message_id ?? null,
    forwardedFromMessageId: record.forwarded_from_message_id ?? null,
    pinnedAt: record.pinned_at ?? null,
  };
}

function isStoredConversationSystemEvent(value: unknown): value is StoredConversationSystemEvent {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === "string"
    && typeof record.conversation_id === "string"
    && (typeof record.client_id === "string" || typeof record.client_id === "number")
    && typeof record.message_id === "string"
    && record.event_type === "message_pinned"
    && typeof record.actor_id === "string"
    && (record.actor_role === "manager" || record.actor_role === "client")
    && typeof record.actor_name === "string"
    && typeof record.created_at === "string";
}

function systemEventFromRecord(record: StoredConversationSystemEvent): ConversationSystemEvent {
  return {
    id: record.id,
    conversationId: record.conversation_id,
    clientId: String(record.client_id),
    messageId: record.message_id,
    eventType: record.event_type,
    actorId: record.actor_id,
    actorRole: record.actor_role,
    actorName: record.actor_name,
    createdAt: record.created_at,
  };
}

function documentCategoryFromDatabase(category: string): DocumentCategory {
  const trimmed = category.trim();
  if (!trimmed || trimmed === "Other") return "other";
  return trimmed;
}

function isStoredAccountantDocument(value: unknown): value is StoredAccountantDocument {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === "string"
    && typeof row.accountant_id === "string"
    && typeof row.accountant_name === "string"
    && typeof row.manager_id === "string"
    && (typeof row.client_id === "string" || row.client_id === null)
    && (typeof row.request_id === "string" || row.request_id === null)
    && typeof row.submission_status === "string"
    && typeof row.document_type === "string"
    && typeof row.storage_path === "string"
    && typeof row.file_name === "string"
    && typeof row.mime_type === "string"
    && (typeof row.size_bytes === "number" || typeof row.size_bytes === "string")
    && typeof row.created_at === "string"
    && typeof row.signed_url === "string";
}

async function fetchManagerAccountantDocuments(
  supabase: NonNullable<ReturnType<typeof getSupabaseClient>>,
): Promise<ClientDocument[]> {
  let accessToken = await getServerManagedAccessToken(supabase);
  if (!accessToken) throw new Error("Sign in again to load Accountant submissions.");

  const requestDocuments = (token: string) => fetch("/api/accountant/documents", {
    cache: "no-store",
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  let response = await requestDocuments(accessToken);
  if (response.status === 401) {
    const restored = await restoreServerManagedSession(supabase);
    if (!restored.authenticated) throw new Error("Your session expired. Sign in again.");
    const refreshedAccessToken = await getServerManagedAccessToken(supabase);
    if (!refreshedAccessToken || refreshedAccessToken === accessToken) {
      throw new Error("Your session could not be refreshed. Sign in again.");
    }
    accessToken = refreshedAccessToken;
    response = await requestDocuments(accessToken);
  }
  const result = await response.json() as { data?: unknown; error?: string };
  if (!response.ok || !Array.isArray(result.data)) {
    throw new Error(result.error || `Accountant document request failed (HTTP ${response.status}).`);
  }
  if (!result.data.every(isStoredAccountantDocument)) {
    throw new Error("The database returned invalid accountant document records.");
  }

  return result.data.map((document): ClientDocument => ({
    id: `accountant:${document.id}`,
    clientId: document.client_id,
    uploadedBy: document.accountant_id,
    uploadedByName: document.accountant_name,
    storagePath: document.storage_path,
    signedUrl: document.signed_url,
    fileName: document.file_name,
    mimeType: document.mime_type,
    sizeBytes: Number(document.size_bytes),
    category: documentCategoryFromDatabase(document.document_type),
    createdAt: document.created_at,
    source: "accountant",
  }));
}

function isMissingClientDocumentCategory(error: { code?: string; message: string }) {
  return error.code === "42703"
    || error.code === "PGRST204"
    || (/category/i.test(error.message)
      && /(column|schema cache)/i.test(error.message)
      && /(does not exist|could not find|not found)/i.test(error.message));
}

function documentFileType(fileName: string, mimeType: string) {
  const extension = fileName.split(".").pop()?.toLowerCase();
  if (extension === "pdf" || mimeType === "application/pdf") return "PDF";
  if (["xls", "xlsx", "csv"].includes(extension ?? "")) return "Excel";
  if (["jpg", "jpeg", "png", "webp", "heic"].includes(extension ?? "") || mimeType.startsWith("image/")) return "Image";
  if (["doc", "docx"].includes(extension ?? "")) return "Word";
  return extension?.toUpperCase() || "File";
}

function formatFileSize(sizeBytes: number) {
  if (sizeBytes < 1024 * 1024) return `${Math.max(1, Math.round(sizeBytes / 1024))} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readNotificationIds(userId: string) {
  const stored = window.localStorage.getItem(`autolyn-read-notifications-${userId}`);
  if (!stored) return new Set<string>();
  const parsed: unknown = JSON.parse(stored);
  if (!Array.isArray(parsed) || !parsed.every((id) => typeof id === "string")) {
    throw new Error("Saved notification read state is invalid.");
  }
  return new Set(parsed);
}

function formatRelativeTime(timestamp: string, locale: Locale) {
  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - Date.parse(timestamp)) / 1000));
  const value = elapsedSeconds < 60
    ? Math.max(1, elapsedSeconds)
    : elapsedSeconds < 3600
      ? Math.floor(elapsedSeconds / 60)
      : elapsedSeconds < 86400
        ? Math.floor(elapsedSeconds / 3600)
        : Math.floor(elapsedSeconds / 86400);
  const unit: Intl.RelativeTimeFormatUnit = elapsedSeconds < 60
    ? "second"
    : elapsedSeconds < 3600
      ? "minute"
      : elapsedSeconds < 86400
        ? "hour"
        : "day";
  const localeTag = locale === "fr" ? "fr-DZ" : locale === "ar" ? "ar-DZ" : "en";
  return new Intl.RelativeTimeFormat(localeTag, { numeric: "auto", style: "narrow" }).format(-value, unit);
}

const hours24 = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, "0"));
const minutes60 = Array.from({ length: 60 }, (_, minute) => String(minute).padStart(2, "0"));

function getDeviceTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function formatUtcOffset(value: string | number, timeZone = getDeviceTimeZone()) {
  const date = new Date(value);
  const timeZoneName = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "shortOffset",
  }).formatToParts(date).find((part) => part.type === "timeZoneName")?.value;
  if (!timeZoneName) throw new RangeError(`Unable to determine UTC offset for ${timeZone}.`);
  return timeZoneName === "GMT" ? "UTC+0" : timeZoneName.replace(/^GMT/u, "UTC");
}

function formatDateTime24(value: string | number, locale: Locale, timeZone = getDeviceTimeZone()) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return String(value);
  const dateLocale = locale === "fr" ? "fr-DZ" : locale === "ar" ? "ar-DZ" : "en-GB";
  const parts = new Intl.DateTimeFormat(dateLocale, {
    timeZone,
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => {
    const value = parts.find((item) => item.type === type)?.value;
    if (!value) throw new RangeError(`Unable to format deadline part: ${type}.`);
    return value;
  };
  return `${part("day")} ${part("month")} ${part("year")}, ${part("hour")}:${part("minute")} (${formatUtcOffset(date.getTime(), timeZone)})`;
}

function DeadlineCurrentSummary({
  deadlineAt,
  draftDeadlineAt,
  now,
  locale,
  t,
}: {
  deadlineAt: string;
  draftDeadlineAt?: number;
  now: number;
  locale: Locale;
  t: (text: string) => string;
}) {
  const parsedDraftDeadline = typeof draftDeadlineAt === "number" && Number.isFinite(draftDeadlineAt)
    ? draftDeadlineAt
    : null;
  const isDraft = parsedDraftDeadline !== null;
  const parsedDeadline = parsedDraftDeadline ?? Date.parse(deadlineAt);
  if (!Number.isFinite(parsedDeadline)) return null;

  const isOverdue = parsedDeadline <= now;
  const totalSeconds = Math.floor(Math.abs(parsedDeadline - now) / 1000);
  const hours = String(Math.floor(totalSeconds / 3600)).padStart(2, "0");
  const minutes = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, "0");
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  const timeZone = getDeviceTimeZone();
  const utcOffset = formatUtcOffset(parsedDeadline, timeZone);
  const formattedDeadline = formatDateTime24(parsedDeadline, locale, timeZone);
  const formattedDeadlineValue = formattedDeadline.slice(0, -` (${utcOffset})`.length);
  const formattedDeadlineParts = formattedDeadlineValue.split(/([,،])/u);

  return (
    <div className="deadline-current-summary">
      <p className="deadline-current">
        <Icon name="calendar" size={15} />
        <span>
          <strong>{t(isDraft ? "Selected deadline:" : "Current deadline:")}</strong>{" "}
          <span className="deadline-current-value">
            {formattedDeadlineParts.map((part, index) => (
              part === "," || part === "،"
                ? <span className="deadline-current-separator" key={index}>{part}</span>
                : <span key={index}>{part}</span>
            ))}
            {" "}<span className="deadline-current-value-timezone">({utcOffset})</span>
          </span>
        </span>
      </p>
      <div className="deadline-current-time-row">
        <span className={`deadline-current-countdown${isOverdue ? " overdue" : ""}`} dir="ltr">
          <Icon name="clock" size={14} />
          {isOverdue ? "+" : ""}{hours}h {minutes}m {seconds}s {t(isOverdue ? "Overdue" : "remaining")}
        </span>
      </div>
    </div>
  );
}

function recognizePhoneCountry(value: string, selectedCountry: CountryCode) {
  const trimmed = value.trim();
  const internationalNumber = trimmed.startsWith("00")
    ? `+${trimmed.slice(2)}`
    : trimmed;
  // Only auto-detect once enough characters are typed/pasted, so typing "+1" doesn't wipe the field.
  if (!internationalNumber.startsWith("+") || internationalNumber.length < 7) {
    return { country: selectedCountry, phone: value };
  }

  const parsedNumber = parsePhoneNumberFromString(internationalNumber, { extract: false });
  if (parsedNumber?.country) {
    return { country: parsedNumber.country, phone: parsedNumber.formatNational() };
  }

  const digits = internationalNumber.replace(/\D/g, "");
  const matches = phoneCountries.filter(({ callingCode }) => digits.startsWith(callingCode));
  const match = matches.find(({ country }) => country === selectedCountry)
    ?? matches.find(({ country }) => country === "US")
    ?? matches[0];
  if (!match) return { country: selectedCountry, phone: value };

  return {
    country: match.country,
    phone: digits.slice(match.callingCode.length),
  };
}

const translations: Record<Exclude<Locale, "en">, Record<string, string>> = {
  fr: {
    "Main navigation": "Navigation principale", WORKSPACE: "ESPACE DE TRAVAIL", Dashboard: "Tableau de bord", Clients: "Clients", Messages: "Messages",
    Home: "Accueil", Support: "Assistance", Contact: "Contact", "Secondary navigation": "Navigation secondaire",
    Templates: "Modèles", Settings: "Paramètres", "Free plan": "Forfait gratuit", "Free Plan": "Forfait gratuit", "Starter Plan": "Forfait Starter", "Pro Plan": "Forfait Pro", "4 of 10 client spaces used": "4 espaces clients sur 10 utilisés",
    "Manage plan": "Gérer l’offre", "Choose Starter": "Choisir Starter", "Free trial": "Essai gratuit", "Demo trial": "Essai démo", "Demo preview — no payment or paid access": "Aperçu démo — sans paiement ni accès payant", "Demo trial ended. Choose a plan to continue.": "L’essai démo est terminé. Choisissez une offre pour continuer.", "day left": "jour restant", "days left": "jours restants", "Your 7-day free trial has ended. Choose a plan to continue.": "Votre essai gratuit de 7 jours est terminé. Choisissez une offre pour continuer.", "Workspace owner": "Responsable de l’espace", Workspace: "Espace de travail", "client spaces used": "espaces clients utilisés",
    "Search clients...": "Rechercher des clients...", Search: "Rechercher", Notifications: "Notifications", "Mark all as read": "Tout marquer comme lu",
    Filters: "Filtres",
    Documents: "Documents", "Browse and manage files shared by your clients.": "Parcourez et gérez les fichiers partagés par vos clients.",
    "Filter documents by client": "Filtrer les documents par client", "Filter documents by category": "Filtrer les documents par catégorie",
    "Files submitted to your workspace will appear here.": "Les fichiers envoyés à votre espace de travail apparaîtront ici.",
    "View client uploads": "Voir les fichiers du client", clients: "clients",
    "Client conversations": "Conversations clients", "Search conversations...": "Rechercher des conversations...",
    "Select a conversation": "Sélectionnez une conversation", "No messages yet. Send the first message.": "Aucun message. Envoyez le premier.",
    "Write a message...": "Écrire un message...", Send: "Envoyer", "Could not load messages.": "Impossible de charger les messages.",
    Retry: "Réessayer",
    "Could not send this message.": "Impossible d’envoyer ce message.", "Could not mark messages as read.": "Impossible de marquer les messages comme lus.",
    "Could not update this message.": "Impossible de modifier ce message.", "Could not delete this message.": "Impossible de supprimer ce message.",
    "Pinned messages": "Messages épinglés", "Replace oldest pin?": "Remplacer le message épinglé le plus ancien ?", "Your pin will replace the oldest one.": "Le nouvel épinglage remplacera le plus ancien.", "Next pinned message": "Message épinglé suivant", "Jump to pinned message": "Aller au message épinglé",
    "You pinned a message.": "Vous avez épinglé un message.", "pinned a message.": "a épinglé un message.", "A participant": "Un participant",
    "Persistent pin notifications require Supabase migration 20261212000000_pinned_message_system_events.sql.": "Les notifications d’épinglage persistantes nécessitent la migration Supabase 20261212000000_pinned_message_system_events.sql.",
    "Delete this message?": "Supprimer ce message ?", "Confirm delete?": "Confirmer la suppression ?", "Confirm delete message": "Confirmer la suppression du message",
    "Message actions": "Actions du message", "Reply, forward, and pin require the latest Supabase Messages migration.": "Répondre, transférer et épingler nécessitent la dernière migration Supabase des messages.", "Message info": "Infos du message", Reply: "Répondre", Copy: "Copier", Forward: "Transférer", Pin: "Épingler", Unpin: "Désépingler", Pinned: "Épinglé", "Forwarded message": "Message transféré", "Replying to": "En réponse à", Read: "Lu", "Not read": "Non lu", "Read by client": "Lu par le client", "Read by you": "Lu par vous", "Not read yet": "Pas encore lu", "Forward to": "Transférer à", "Choose a client": "Choisir un client", Copied: "Copié", Forwarded: "Transféré", "Sent at": "Envoyé le", "Read at": "Lu le", "Original message unavailable": "Message d’origine indisponible",
    "Edit message": "Modifier le message", "Editing message": "Modification du message", "Cancel editing": "Annuler la modification", "(edited)": "(modifié)", "Delete message": "Supprimer le message",
    Edit: "Modifier", Save: "Enregistrer", "Saving…": "Enregistrement…", "Deleting…": "Suppression…",
    "Messages must be 4,000 characters or fewer.": "Les messages ne peuvent pas dépasser 4 000 caractères.",
    All: "Tout", "All Clients": "Tous les clients", "Bank Statements": "Relevés bancaires",
    Invoices: "Factures", "Tax Forms": "Formulaires fiscaux", Payroll: "Paie", Receipts: "Reçus", Other: "Autre",
    "Search documents...": "Rechercher des documents...", "Upload document": "Téléverser un document",
    "New document type...": "Nouveau type de document...",
    Add: "Ajouter", "This document type already exists.": "Ce type de document existe déjà.",
    "Document types": "Types de documents", "Document Types": "Types de documents", "Added document types": "Types ajoutés", "Assign to Accountant": "Attribuer au comptable", "Match by client email automatically": "Associer automatiquement par e-mail", "Manage Accountants": "Gérer les comptables",
    "Add type": "Ajouter un type", "Add document type": "Ajouter un type de document",
    "Delete document type": "Supprimer le type de document", "Delete type": "Supprimer le type",
    "Use type": "Utiliser ce type", document: "document", "Type name": "Nom du type",
    Description: "Description", Optional: "Optionnel", "Custom document type.": "Type de document personnalisé.",
    "e.g. Balance sheet": "Ex. Bilan annuel", "e.g. Annual balance sheet and notes.": "Ex. Bilan financier annuel et annexes.",
    "Create and manage document types for your client requests and uploads.": "Créez et gérez les types de documents pour vos demandes et dépôts clients.",
    "Add a new document type for your requests and uploads.": "Ajoutez un nouveau type de document pour vos demandes et dépôts.",
    "Existing uploaded files will remain accessible under All.": "Les fichiers déjà téléversés resteront accessibles sous Tout.",
    "No document types yet. Click Add type to create one.": "Aucun type de document pour le moment. Cliquez sur Ajouter un type pour en créer un.",
    "Monthly bank account statements and transaction summaries.": "Relevés bancaires mensuels et récapitulatifs des opérations.",
    "Sales invoices, supplier bills, and credit notes.": "Factures de vente, factures fournisseurs et avoirs.",
    "Tax declarations, filings, and official tax notices.": "Déclarations fiscales, dépôts et avis officiels.",
    "Employee payslips, timesheets, and social contributions.": "Fiches de paie, feuilles de temps et cotisations sociales.",
    "Expense receipts, proof of payment, and petty cash.": "Reçus de dépenses, justificatifs de paiement et petite caisse.",
    "Additional supporting documents and miscellaneous files.": "Pièces justificatives complémentaires et fichiers divers.",
    "Select a client": "Sélectionner un client", "No documents found": "Aucun document trouvé",
    "Could not load documents.": "Impossible de charger les documents.", "Document uploaded successfully.": "Document téléversé.",
    "Share Document": "Partager le document",
    "Secure Sharing": "Partage sécurisé",
    "Share securely with the company manager.": "Partagez en toute sécurité avec le responsable de l’entreprise.",
    "Send via email": "Envoyer par e-mail",
    "Send the original document file from CountaDocs to any email address.": "Envoyez le fichier original du document depuis CountaDocs à n’importe quelle adresse e-mail.",
    "Enter manager's email (e.g. manager@company.com)": "Saisissez l’e-mail du responsable (ex. manager@company.com)",
    "Send via WhatsApp": "Envoyer via WhatsApp",
    "Opens WhatsApp with a secure link.": "Ouvre WhatsApp avec un lien sécurisé.",
    "Enter phone number (e.g. +213 ...)": "Saisissez un numéro de téléphone (ex. +213 ...)",
    "Enter a valid phone number.": "Saisissez un numéro de téléphone valide.",
    "Provider:": "Fournisseur :",
    "Remember my choice": "Mémoriser mon choix",
    "Could not save your email provider preference.": "Impossible d’enregistrer votre préférence de fournisseur e-mail.",
    "Email sent successfully!": "E-mail envoyé avec succès !",
    "Sending...": "Envoi...",
    "Could not confirm the email request. Check before retrying.": "Impossible de confirmer la demande d’e-mail. Vérifiez avant de réessayer.",
    "Could not send this email.": "Impossible d’envoyer cet e-mail.",
    "The document was downloaded. Attach it in the WhatsApp chat.": "Le document a été téléchargé. Joignez-le dans la conversation WhatsApp.",
    "Choose the WhatsApp contact in the share panel to send the attached document.": "Choisissez le contact WhatsApp dans le panneau de partage pour envoyer le document joint.",
    "Sign in again to share this document.": "Reconnectez-vous pour partager ce document.",
    "Copy secure link": "Copier le lien sécurisé",
    "Copy view-only link to paste into messages or email.": "Copiez le lien en lecture seule pour le coller dans un message ou un e-mail.",
    "Hello, please review the document": "Bonjour, veuillez consulter le document",
    "via this secure link:": "via ce lien sécurisé :",
    "Secure links expire in 7 days.": "Les liens sécurisés expirent dans sept jours.",
    "Secure link is still being prepared.": "Le lien sécurisé est en cours de préparation.",
    "Could not copy the secure link.": "Impossible de copier le lien sécurisé.",
    "Could not create the secure share link.": "Impossible de créer le lien de partage sécurisé.",
    "Copied!": "Copié !",
    Done: "Terminé",
    Uploads: "Dépôts", Share: "Partager", Delete: "Supprimer", "Delete client": "Supprimer le client",
    "Are you sure you want to delete": "Voulez-vous vraiment supprimer",
    "This will also permanently remove all their uploaded documents.": "Tous ses documents téléversés seront également supprimés définitivement.",
    "You are all caught up!": "Vous êtes à jour !", "Loading notifications…": "Chargement des notifications…",
    "Loading documents…": "Chargement des documents…",
    "Workspace uploads will show here.": "Les fichiers déposés dans votre espace de travail s’afficheront ici.",
    "New document received": "Nouveau document reçu",
    "The clients uploads will appear here.": "Les fichiers déposés par vos clients apparaîtront ici.", "YOUR ACCOUNTING WORKSPACE": "VOTRE ESPACE COMPTABLE",
    "Good morning": "Bonjour", "Good afternoon": "Bon après-midi", "Good evening": "Bonsoir", "Here’s what’s happening with your client documents.": "Voici l’activité récente de vos documents clients.",
    "New request": "Nouvelle demande", "Workspace overview": "Aperçu de l’espace", "Active requests": "Demandes actives",
    "from last month": "par rapport au mois dernier", "Pending uploads": "Documents en attente", Across: "Pour",
    "4 clients": "4 clients", "Documents received": "Documents reçus", "this month": "ce mois-ci",
    "Waiting on clients": "En attente des clients", "Needs your attention": "À traiter", "No uploads yet": "Aucun dépôt pour le moment", "Awaiting first upload": "En attente d’un premier dépôt", "All clients up to date": "Tous les clients sont à jour", From: "De", client: "client", "Client document requests": "Demandes de documents clients",
    "Keep your client work moving forward.": "Faites avancer le travail de vos clients.", "View all": "Tout voir",
    "Document activity": "Activité des documents", "Nudge sent": "Relance envoyée",
    "Documents submitted": "Documents transmis", "Deadline set": "Échéance définie", Overdue: "En retard", Due: "Échéance",
    "Awaiting client action": "En attente du client", "complete": "terminé", "More options for": "Plus d’options pour",
    "Open": "Ouvrir", "No requests match": "Aucune demande ne correspond à", "No active client requests yet.": "Aucune demande client active pour le moment.", "Review file": "Examiner le fichier",
    "No uploads match": "Aucun document ne correspond à", "Showing": "Affichage de", "active requests": "demandes actives",
    "recent uploads": "documents récents", "See all activity": "Voir toute l’activité", "Recent activity": "Activité récente",
    "The latest updates from your workspace.": "Les dernières nouveautés de votre espace.", "More activity options": "Plus d’options d’activité",
    "uploaded": "a téléversé", "Uploaded by": "Déposé par", "12 minutes ago": "il y a 12 minutes", "Reminder sent to": "Rappel envoyé à",
    "1 hour ago": "il y a 1 heure", "completed": "a terminé", "Payroll documents": "Documents de paie", Yesterday: "Hier",
    "Set up a request template once and reuse it for every client.": "Créez un modèle de demande et réutilisez-le pour chaque client.",
    "Explore templates": "Découvrir les modèles", "YOUR WORKSPACE": "VOTRE ESPACE", "Manage your client relationships and their documents.": "Gérez vos clients et leurs documents.",
    "Your clients": "Vos clients", "client workspaces": "espaces clients", request: "demande", requests: "demandes",
    "active request": "demande active",
    "SAVE TIME ON REPEAT WORK": "GAGNEZ DU TEMPS AU QUOTIDIEN", "Request templates": "Modèles de demande",
    "Start with a template and tailor document requests to each client.": "Partez d’un modèle et adaptez les demandes à chaque client.",
    "Use template": "Utiliser le modèle", "WORKSPACE PREFERENCES": "PRÉFÉRENCES DE L’ESPACE",
    "Manage your CountaDocs workspace and profile.": "Gérez votre espace CountaDocs et votre profil.", "Workspace profile": "Profil de l’espace",
    "Your accounting practice details.": "Les informations de votre cabinet comptable.", "Workspace name": "Nom de l’espace",
    "Enter your workspace name": "Saisissez le nom de votre espace",
    "Workspace name saved in this demo.": "Nom de l’espace enregistré dans cette démo.",
    "Owner name": "Nom du responsable", "Email address": "Adresse e-mail", "Save changes": "Enregistrer",
    "Changes saved": "Modifications enregistrées", "Simple, secure client document collection.": "La collecte de documents clients, simple et sécurisée.",
    "Create a document request": "Créer une demande de documents", "Choose a client and the documents you need from them.": "Choisissez un client et les documents à demander.",
    "Client name": "Nom du client", "e.g. Acme Accounting": "Ex. Cabinet ABC", "Request template": "Modèle de demande",
    "Choose a template...": "Choisir un modèle...", "Custom document request": "Demande de documents personnalisée",
    "Enter a client name and choose a request type.": "Saisissez le nom du client et choisissez un type de demande.",
    Cancel: "Annuler", Continue: "Continuer", "Create request": "Créer la demande",
    "Client records are saved to your workspace account.": "Les fiches clients sont enregistrées dans votre espace de travail.",
    "Close dialog": "Fermer", "View": "Voir",
    "Open profile settings": "Ouvrir les paramètres du profil", active: "en cours",
    "Bank statement": "Relevé bancaire",
    "Expense receipts": "Justificatifs de frais", "Today, 10:42 AM": "Aujourd’hui, 10 h 42",
    "Today, 09:18 AM": "Aujourd’hui, 9 h 18", "Yesterday, 04:35 PM": "Hier, 16 h 35",
    "Monthly bookkeeping": "Comptabilité mensuelle", "Year-End Tax": "Déclaration fiscale annuelle",
    "Monthly Payroll": "Paie mensuelle", "New Client Onboarding": "Intégration d’un nouveau client",
    "Year-end tax preparation": "Préparation fiscale annuelle", "Monthly payroll": "Gestion mensuelle de la paie",
    "New client onboarding": "Intégration d’un nouveau client", "Bank statements, receipts, invoices, and expense reports.": "Relevés bancaires, reçus, factures et notes de frais.",
    "Financial statements, tax forms, and supporting records.": "États financiers, formulaires fiscaux et pièces justificatives.",
    "Timesheets, payroll changes, and employee records.": "Feuilles de temps, changements de paie et dossiers employés.",
    "Gather the essentials to get a new client set up.": "Rassemblez les documents nécessaires à l’accueil d’un nouveau client.",
    "Client full name": "Nom complet du client", "Company name": "Nom de l’entreprise",
    "Edit client details": "Modifier les informations du client", "Update the client’s contact and document information.": "Mettez à jour les coordonnées et les informations sur les documents du client.",
    "Save client details": "Enregistrer les informations du client", "Client details saved.": "Informations du client enregistrées.",
    "e.g. Amine Benali": "Ex. Amine Benali", "e.g. ACME Accounting": "Ex. Cabinet ACME",
    "name@company.com": "nom@entreprise.com", "e.g. +213 555 01 23 45": "Ex. +213 555 01 23 45",
    "Phone number": "Numéro de téléphone", "Country code": "Indicatif du pays",
    "Enter a valid phone number for the selected country.": "Saisissez un numéro de téléphone valide pour le pays sélectionné.",
    "Choose a country code, or paste an international number to detect it automatically.": "Choisissez un indicatif ou collez un numéro international pour le détecter automatiquement.",
    "Search countries": "Rechercher un pays",
    "No countries found": "Aucun pays trouvé",
    "Document set": "Ensemble de documents",
    "Choose a document set...": "Choisir un ensemble de documents...",
    "Register client & create request": "Enregistrer le client et créer la demande",
    "Enter the client’s name, company, a valid email, phone, and document set.": "Saisissez le nom du client, son entreprise, un e-mail valide, un téléphone et un ensemble de documents.",
    "A client with this email is already registered.": "Un client avec cette adresse e-mail est déjà enregistré.",
    "The client database has not been set up yet. In Supabase SQL Editor, run the client notifications migration, then reload this page.": "La base de données clients n’est pas encore configurée. Dans l’éditeur SQL Supabase, exécutez la migration des notifications client, puis rechargez cette page.",
    Nudge: "Relancer", "Nudge queued": "Relance mise en attente",
    Deadline: "Échéance", "Deadline Timer": "Minuteur d’échéance", "Deadline Tracker": "Suivi d’échéance", "On time": "À temps", "View Tracker": "Voir le suivi", "Hide Tracker": "Masquer le suivi", "Close countdown": "Fermer le compte à rebours", "Before deadline": "Avant l’échéance", "Time remaining": "Temps restant", "Time overdue": "Temps de retard", "Overdue by": "En retard de", "Ends on": "Prend fin le", "Preview after deadline": "Aperçu après l’échéance", "The countdown automatically switches to overdue tracking when the deadline passes.": "Le compte à rebours passe automatiquement au suivi de retard une fois l’échéance dépassée.", remaining: "restant", Hours: "Heures", Minutes: "Minutes", Seconds: "Secondes", "Set submission deadline": "Définir une échéance de dépôt",
    "Submission deadline": "Échéance de dépôt",
    "Due date": "Date limite", "Due time": "Heure limite", "Current deadline:": "Échéance actuelle :", "Selected deadline:": "Échéance sélectionnée :",
    Hour: "Heure", Minute: "Minute",
    "Set Deadline": "Définir l’échéance", "Update Deadline": "Modifier l’échéance",
    "Remove deadline": "Supprimer l’échéance", "Are you sure you want to remove this deadline?": "Voulez-vous vraiment supprimer cette échéance ?", OK: "OK",
    "Deadline set.": "Échéance définie.", "Deadline removed.": "Échéance supprimée.",
    "Deadline set and push notification sent to the client.": "Échéance définie et notification push envoyée au client.",
    "Deadline set. Saved in-app notice; push delivery will activate once the client enables notifications in the app.": "Échéance définie. Avis enregistré dans l’application ; les notifications push seront envoyées dès que le client les activera.",
    "Deadline set, but push notification delivery failed.": "Échéance définie, mais l’envoi de la notification push a échoué.",
    "Choose a future date and time for the deadline.": "Choisissez une date et une heure futures pour l’échéance.",
    "Sign in again to set a deadline.": "Reconnectez-vous pour définir une échéance.",
    "Could not save this deadline.": "Impossible d’enregistrer cette échéance.",
    "The deadline notification could not be sent.": "La notification de l’échéance n’a pas pu être envoyée.",
    "This sample client is not connected to notifications. Add a real client record first.": "Ce client de démonstration n’est pas connecté aux notifications. Ajoutez d’abord un vrai client.",
    "Push alerts go to clients who sign in to the CountaDocs phone app with this verified email.": "Les notifications push sont envoyées aux clients qui se connectent à l’application mobile CountaDocs avec cette adresse e-mail vérifiée.",
    "Messages and push alerts are available in the website and client app.": "Les messages et notifications sont disponibles sur le site et dans l’application client.",
    "No clients yet. Add your first client with New request.": "Aucun client pour le moment. Ajoutez-en un avec Nouvelle demande.",
    "Enter the phone number in international format, for example +213 555 01 23 45.": "Saisissez le numéro au format international, par exemple +213 555 01 23 45.",
    "Could not load client records.": "Impossible de charger les dossiers clients.",
    "Clients are available; deadlines require Supabase migration 20261208000000_client_submission_deadlines.sql.": "Les clients sont disponibles ; les échéances nécessitent la migration Supabase 20261208000000_client_submission_deadlines.sql.",
    "Could not load notifications because client records failed to load.": "Impossible de charger les notifications car les dossiers clients n’ont pas pu être chargés.",
    "Could not load messages because client records failed to load.": "Impossible de charger les messages car les dossiers clients n’ont pas pu être chargés.",
    "Sign in again to load your clients.": "Reconnectez-vous pour charger vos clients.",
    "The database returned invalid client records.": "La base de données a renvoyé des dossiers clients invalides.",
    "Sign in again to add a client.": "Reconnectez-vous pour ajouter un client.",
    "Sign in again to delete this client.": "Reconnectez-vous pour supprimer ce client.",
    "Could not delete the client record.": "Impossible de supprimer la fiche client.",
    "Saving the client timed out. Check the client list before retrying.": "L’enregistrement du client a expiré. Vérifiez la liste des clients avant de réessayer.",
    "Accountant reminder": "Rappel du comptable", "New client and request": "Nouveau client et demande",
    "No clients match": "Aucun client ne correspond à",
    "Bookkeeping, tax documents, and client requests—organized in one calm workspace.": "Comptabilité, documents fiscaux et demandes clients réunis dans un espace simple.",
    "Less paperwork. More peace of mind.": "Moins de paperasse. Plus de sérénité.",
    "Your work,": "Votre travail,",
    "beautifully in order.": "parfaitement organisé.",
    "Collect the papers, receipts, and tax documents your clients need to send—with a clear place for everything.": "Rassemblez les documents, reçus et pièces fiscales de vos clients, avec une place pour chaque chose.",
    "Get started": "Commencer", "Sign in": "Se connecter",
    "Everything your paperwork needs.": "Tout ce qu’il faut pour vos documents.",
    "Documents without the digging": "Retrouvez facilement vos documents",
    "Keep tax forms, receipts, and statements together for each client.": "Rassemblez les formulaires fiscaux, reçus et relevés de chaque client.",
    "Gentle client follow-ups": "Relances clients en douceur",
    "See what’s missing and nudge clients when documents are due.": "Voyez les pièces manquantes et rappelez aux clients les échéances.",
    "A clear picture of every task": "Une vue claire de chaque tâche",
    "Track tax prep, bookkeeping, and payroll requests at a glance.": "Suivez en un coup d’œil la fiscalité, la comptabilité et la paie.",
    "Simple client document management": "Gestion simple des documents clients",
    "Access your workspace": "Accédez à votre espace",
    "Enter your email and we’ll send you a 6-digit verification code.": "Saisissez votre e-mail et nous vous enverrons un code de vérification à 6 chiffres.",
    "A six-digit code has been requested. Check your inbox and spam folder.": "Un code à six chiffres a été demandé. Vérifiez votre boîte de réception et vos courriers indésirables.",
    "Existing account found. A sign-in code was sent to your email.": "Un compte existe déjà. Un code de connexion a été envoyé à votre adresse e-mail.",
    "This email is not authorized for manager access. Contact your administrator.": "Cette adresse e-mail n’est pas autorisée à accéder à l’espace manager. Contactez votre administrateur.",
    "Could not verify manager access. Please try again.": "Impossible de vérifier l’accès manager. Réessayez.",
    "Could not send the verification code. Please try again later.": "Impossible d’envoyer le code de vérification. Réessayez plus tard.",
    "Manage manager accounts": "Gérer les comptes des managers",
    "Enter the 6-digit code sent to your email.": "Saisissez le code à 6 chiffres envoyé à votre e-mail.",
    "A 6-digit verification code has been sent to your email.": "Un code de vérification à 6 chiffres a été envoyé à votre e-mail.",
      "Choose your role": "Choisissez votre rôle",
      Manager: "Gestionnaire",
      Accountant: "Comptable",
      "Create and manage a workspace": "Créer et gérer un espace de travail",
      "Join a manager workspace": "Rejoindre l’espace d’un gestionnaire",
      "GET STARTED": "COMMENCER",
      "How will you use CountaDocs?": "Comment souhaitez-vous utiliser CountaDocs ?",
      "Choose your role to continue.": "Choisissez votre rôle pour continuer.",
      "Create and manage a workspace. Choose a manager plan to continue.": "Créez et gérez un espace de travail. Choisissez un forfait manager pour continuer.",
      "Continue to plans": "Continuer vers les forfaits",
      "Join a manager workspace. No separate subscription is needed.": "Rejoignez l’espace d’un gestionnaire. Aucun abonnement distinct n’est nécessaire.",
      "Continue to sign in": "Continuer vers la connexion",
      "Back to role selection": "Retour au choix du rôle",
    "Account creation is disabled. Please contact support.": "La création de compte est désactivée. Veuillez contacter l’assistance.",
    "Invalid or expired 6-digit code. Please check and try again.": "Code à 6 chiffres invalide ou expiré. Vérifiez et réessayez.",
    "6-digit verification code": "Code de vérification à 6 chiffres",
    "Change email": "Changer d’e-mail",
    "Check your inbox or spam folder. Only the newest code works.": "Vérifiez votre boîte de réception ou vos spams. Seul le code le plus récent fonctionne.",
    "Resend code": "Renvoyer le code",
    "Resend in": "Renvoyer dans",
    "Send 6-digit code": "Envoyer le code à 6 chiffres",
    "Verify and continue": "Vérifier et continuer",
    "Client Access Password & QR Code": "Mot de passe d’accès client et code QR",
    "Permanent credentials for your clients to enter or scan in the CountaDocs app. They never expire.": "Identifiants permanents à saisir ou scanner par vos clients dans l’application CountaDocs. Ils n’expirent jamais.",
    "Access Code / Password": "Code d’accès / Mot de passe",
    "Permanent · Never expires": "Permanent · N’expire jamais",
    "Download QR": "Télécharger le QR",
    Regenerate: "Régénérer",
    "Generating...": "Génération...",
    "Previous codes remain active forever.": "Les codes précédents restent actifs indéfiniment.",
    "Sign in to your accounting workspace.": "Connectez-vous à votre espace comptable.",
    "Enter your email and we’ll send a sign-up link to create your account.": "Saisissez votre e-mail et nous vous enverrons un lien pour créer votre compte.",
    "A sign-up link is on its way. Check your email to finish creating your account.": "Un lien d’inscription a été envoyé. Consultez votre e-mail pour terminer la création du compte.",
    "Email me a sign-up link": "Recevoir un lien d’inscription",
    "Continue with Google": "Continuer avec Google",
    "Sign up with Google": "S’inscrire avec Google",
    "Choose a Google account": "Choisir un compte Google",
    "or continue with": "ou continuer avec",
    "Or continue with email": "Ou continuer avec un e-mail",
    Email: "E-mail",
    "Continue with email": "Continuer avec l’e-mail",
    Password: "Mot de passe", "Forgot your password?": "Mot de passe oublié ?",
    "Please enter user@domain.com": "Saisissez user@domain.com",
    "Enter a valid email address.": "Saisissez une adresse e-mail valide.",
    "At least 6 characters, 1 number, 1 symbol. Examples: .   ,   @   /": "Au moins 6 caractères, 1 chiffre et 1 symbole. Exemples : .   ,   @   /",
    "Create account": "Créer un compte", "Back to home": "Retour à l’accueil",
    "Google sign-in is not connected yet.": "La connexion Google n’est pas encore configurée.",
    "Authentication is powered by Supabase.": "L’authentification est assurée par Supabase.",
    "Google account": "Compte Google",
    "Email account": "Compte e-mail",
    "Supabase isn’t configured. Add the project URL and publishable key to .env.local, then restart the app.": "Supabase n’est pas configuré. Ajoutez l’URL du projet et la clé publique à .env.local, puis redémarrez l’application.",
    "Check your email for a confirmation link before signing in.": "Consultez votre e-mail et cliquez sur le lien de confirmation avant de vous connecter.",
    "Account created, but you’re not signed in yet. Try signing in.": "Compte créé, mais vous n’êtes pas encore connecté. Essayez de vous connecter.",
    "This email is already registered. Please sign in to access your account.": "Cette adresse e-mail est déjà enregistrée. Connectez-vous pour accéder à votre compte.",
    "Email already Exists": "L’adresse e-mail existe déjà",
    "Wrong password": "Mot de passe incorrect",
    "Show password": "Afficher le mot de passe",
    "Hide password": "Masquer le mot de passe",
    "Password reset link sent. Check your email.": "Le lien de réinitialisation a été envoyé. Consultez vos e-mails.",
    "Sign out": "Se déconnecter",
    "Authentication request failed. Please try again.": "La demande d’authentification a échoué. Réessayez.",
    "Google sign-in is configured in your Supabase project, but could not start.": "Google est configuré dans votre projet Supabase, mais la connexion n’a pas pu démarrer.",
    "Enter your email address first.": "Saisissez d’abord votre adresse e-mail.",
    "Set a new password": "Définir un nouveau mot de passe",
    "Choose a new password.": "Choisissez un nouveau mot de passe.",
    "Password updated successfully.": "Mot de passe mis à jour.",
    "Please wait…": "Veuillez patienter…",
    "Code verification timed out. Try again.": "La vérification du code a expiré. Réessayez.",
    "Add a recovery phone number in Settings after you sign in.": "Ajoutez un numéro de récupération dans les paramètres après connexion.",
    "Password recovery isn’t connected in this demo yet.": "La récupération du mot de passe n’est pas encore disponible dans cette démo.",
    "Recovery phone number": "Téléphone de récupération",
    "Recovery information is demo-only and isn’t connected to account recovery yet.": "Les informations de récupération sont une démonstration et ne sont pas encore reliées à la récupération du compte.",
    "Recovery phone saved in this demo.": "Téléphone de récupération enregistré dans cette démo.",
    "Secure document collection for accounting teams.": "Collecte sécurisée de documents pour les équipes comptables.",
    "Simple client accounting": "Comptabilité client simplifiée",
    "Built for accountants and their clients": "Pensé pour les comptables et leurs clients",
    "Every document, accounted for.": "Chaque document à sa place.",
    "Tax forms · receipts · statements": "Formulaires fiscaux · reçus · relevés",
    "TAX READY": "PRÊT POUR LES IMPÔTS",
    BOOKKEEPING: "COMPTABILITÉ",
    "BUILT FOR THE WORK BEHIND THE NUMBERS": "POUR LE TRAVAIL QUI SE CACHE DERRIÈRE LES CHIFFRES",
    "Tax forms · Receipts · Statements": "Formulaires fiscaux · Reçus · Relevés",
    "Illustration of accounting papers, receipts, and tax documents": "Illustration de documents comptables, reçus et pièces fiscales",
    "COUNTADOCS · YOUR ACCOUNTING WORKSPACE": "COUNTADOCS · VOTRE ESPACE COMPTABLE",
    "Choose a plan for your practice": "Choisissez une offre pour votre cabinet",
    "Simple pricing for calmer client work.": "Des tarifs simples pour mieux gérer vos clients.",
    "MONTHLY": "MENSUEL",
    "YEARLY": "ANNUEL",
    "Save 17%": "Économisez 17 %",
    "per month": "par mois",
    "per year": "par an",
    Starter: "Essentiel",
    Pro: "Pro",
    "7-day free trial": "Essai gratuit de 7 jours",
    "Best value": "Meilleure offre",
    "Start free trial": "Commencer l’essai gratuit",
    "Choose Pro": "Choisir Pro",
    "Up to 10 client workspaces": "Jusqu’à 10 espaces clients",
    "Unlimited client workspaces": "Espaces clients illimités",
    "Document requests and secure uploads": "Demandes de documents et dépôts sécurisés",
    "Email and phone client reminders": "Rappels clients par e-mail et téléphone",
    "Reusable accounting templates": "Modèles comptables réutilisables",
    "Priority support and team access": "Assistance prioritaire et accès équipe",
    "Plan & payment": "Offre et paiement",
    "Select a plan, then review payment setup.": "Choisissez une offre, puis consultez le paiement.",
    "Continue to payment": "Continuer vers le paiement",
    "Payment method": "Mode de paiement",
    "Set up your card": "Configurer votre carte",
    "Payment setup preview": "Aperçu de la configuration du paiement",
    "Card payment is not enabled yet. These fields are a preview only; do not enter real card details.": "Le paiement par carte n’est pas encore activé. Ces champs sont uniquement un aperçu ; ne saisissez pas de vraies coordonnées bancaires.",
    "Card number": "Numéro de carte",
    "Expiry date": "Date d’expiration",
    "Security code": "Cryptogramme",
    "First name": "Prénom",
    "Last name": "Nom",
    "Common card and local payment brands": "Cartes et moyens de paiement courants",
    "Displayed as examples only. Actual methods depend on the payment provider configured for CountaDocs.": "Exemples uniquement. Les moyens réels dépendront du prestataire de paiement configuré pour CountaDocs.",
    "Your selection": "Votre sélection",
    "Change plan": "Modifier l’offre",
    "Continue to account creation": "Continuer vers la création du compte",
    "No payment will be collected in this demo.": "Aucun paiement ne sera effectué dans cette démo.",
    "Step 1 · Choose a plan": "Étape 1 · Choisir une offre",
    "Step 2 · Payment setup": "Étape 2 · Configuration du paiement",
    "Step 3 · Create account": "Étape 3 · Créer un compte",
    "Back to plans": "Retour aux offres",
    "Included in every plan": "Inclus dans toutes les offres",
    "For growing practices": "Pour les cabinets en croissance",
    "For independent practices": "Pour les cabinets indépendants",
    "Billed annually": "Facturé annuellement",
    "Demo pricing only. No subscription is started and no payment is collected.": "Tarifs de démonstration uniquement. Aucun abonnement ni paiement n’est activé.",
    "Review your plan and payment setup.": "Vérifiez votre offre et les paramètres de paiement.",
    "Skip for now (demo)": "Passer pour le moment (démo)",
    "Card payment": "Paiement par carte",
    "Billing period": "Période de facturation",
    "Account owner": "Titulaire du compte",
    "Secure payment by Chargily": "Paiement sécurisé par Chargily",
    "You will be redirected to Chargily’s secure page to pay with CIB or Edahabia.": "Vous serez redirigé vers la page sécurisée de Chargily pour payer avec CIB ou Edahabia.",
    "Your card details are entered on Chargily’s page and never touch CountaDocs.": "Vos données de carte sont saisies sur la page de Chargily et ne passent jamais par CountaDocs.",
    "You won’t be charged until you confirm on the payment page.": "Vous ne serez débité qu’après confirmation sur la page de paiement.",
    "Could not start the payment. Please try again.": "Impossible de démarrer le paiement. Réessayez.",
    "Network error. Please check your connection and try again.": "Erreur réseau. Vérifiez votre connexion et réessayez.",
    "After payment, create an account or sign in with the email you want to use. Your plan links automatically once Chargily verifies payment.": "Après le paiement, créez un compte ou connectez-vous avec l’adresse e-mail de votre choix. Votre offre sera automatiquement associée après vérification du paiement par Chargily.",
    "Payment failed or was cancelled. Please try again.": "Le paiement a échoué ou a été annulé. Réessayez.",
    "Back to workspace": "Retour à l’espace de travail",
    "Confirm & Pay": "Confirmer et payer",
    "Review your plan and proceed to secure payment.": "Vérifiez votre offre et procédez au paiement sécurisé.",
    "Payment Method": "Mode de paiement",
    "Choose how you want to pay": "Choisissez votre mode de paiement",
    "National": "National",
    "International": "International",
    "Select your Algerian card:": "Sélectionnez votre carte algérienne :",
    "Select your international payment method:": "Sélectionnez votre moyen de paiement international :",
    "EDAHABIA": "EDAHABIA",
    "Edahabia Card": "Carte Edahabia",
    "Algérie Poste": "Algérie Poste",
    "CIB": "CIB",
    "CIB Card": "Carte CIB",
    "Algerian Bank Card": "Carte bancaire algérienne",
    "VISA": "VISA",
    "Visa Card": "Carte Visa",
    "Credit or Debit": "Crédit ou Débit",
    "MASTERCARD": "MASTERCARD",
    "Mastercard": "Mastercard",
    "Apple Pay": "Apple Pay",
    "Express Checkout": "Paiement express",
    "You will be securely redirected to Chargily Pay to pay with your selected card.": "Vous serez redirigé en toute sécurité vers Chargily Pay pour payer avec la carte sélectionnée.",
    "Payments processed securely via International Gateway (Gammal Tech).": "Paiement traité de manière sécurisée par Gammal Tech.",
    "Your plan activates after Gammal Tech verifies the payment.": "Votre offre sera activée après vérification du paiement par Gammal Tech.",
    "You will review and authorize the payment on Gammal Tech's secure checkout page.": "Vous vérifierez et validerez le paiement sur la page sécurisée de Gammal Tech.",
    "Works with any Edahabia or CIB card": "Compatible avec toutes les cartes Edahabia ou CIB",
    "Protected by Algerian bank SMS OTP verification": "Protégé par le code de vérification SMS OTP de votre banque",
    "One-time payment for 1 month (no automatic recurring charges)": "Paiement unique pour 1 mois (aucun prélèvement automatique)",
    "One-time payment for 1 year (no automatic recurring charges)": "Paiement unique pour 1 an (aucun prélèvement automatique)",
    "Accepts Visa, Mastercard, and Apple Pay": "Accepte Visa, Mastercard et Apple Pay",
    "Secure international 3D Secure verification": "Vérification internationale sécurisée 3D Secure",
    "Proceed to payment": "Continuer vers le paiement",
    "You will review and authorize the payment on Chargily's secure checkout page.": "Vous vérifierez et validerez le paiement sur la page sécurisée de Chargily.",
    "You will review and authorize the payment on the secure gateway.": "Vous vérifierez et validerez le paiement sur la passerelle sécurisée.",
    "After payment, a sign-in code sent to this email confirms it belongs to you and links your plan.": "Après le paiement, un code envoyé à cette adresse confirme qu’elle vous appartient et relie votre offre à votre compte.",
    "Your plan activates after Chargily verifies payment.": "Votre offre sera activée après vérification du paiement par Chargily.",
    "Verifying payment…": "Vérification du paiement…",
    "Chargily Pay": "Chargily Pay",
    "Secure payment gateway in Algeria": "Passerelle de paiement sécurisée en Algérie",
    "Supports Carte EDAHABIA (Algérie Poste) and CIB bank cards": "Cartes EDAHABIA (Algérie Poste) et CIB acceptées",
    "Secure 256-bit encryption with bank OTP SMS verification": "Chiffrement sécurisé 256-bit et confirmation par code SMS (OTP)",
    "Pay with Chargily (CIB / EDAHABIA)": "Payer avec Chargily (CIB / EDAHABIA)",
    "Click the button to open Chargily and enter your card details.": "Cliquez sur le bouton ci-contre pour ouvrir Chargily et saisir vos coordonnées de carte.",
    documents: "documents",
  },
  ar: {
    "Main navigation": "التنقل الرئيسي", WORKSPACE: "مساحة العمل", Dashboard: "لوحة التحكم", Clients: "العملاء", Messages: "الرسائل",
    Home: "الرئيسية", Support: "الدعم", Contact: "اتصل بنا", "Secondary navigation": "التنقل الثانوي",
    Templates: "القوالب", Settings: "الإعدادات", "Free plan": "الخطة المجانية", "Free Plan": "الخطة المجانية", "Starter Plan": "الخطة الأساسية", "Pro Plan": "الخطة الاحترافية", "4 of 10 client spaces used": "تم استخدام 4 من أصل 10 مساحات للعملاء",
    "Manage plan": "إدارة الخطة", "Choose Starter": "اختيار الخطة الأساسية", "Free trial": "تجربة مجانية", "Demo trial": "تجربة تجريبية", "Demo preview — no payment or paid access": "معاينة تجريبية — دون دفع أو صلاحيات مدفوعة", "Demo trial ended. Choose a plan to continue.": "انتهت التجربة التوضيحية. اختر خطة للمتابعة.", "day left": "يوم متبقٍ", "days left": "أيام متبقية", "Your 7-day free trial has ended. Choose a plan to continue.": "انتهت تجربتك المجانية لمدة 7 أيام. اختر خطة للمتابعة.", "Workspace owner": "مدير مساحة العمل", Workspace: "مساحة العمل", "client spaces used": "مساحات عمل العملاء المستخدمة",
    "Search clients...": "ابحث عن العملاء...", Search: "بحث", Notifications: "الإشعارات", "Mark all as read": "تحديد الكل كمقروء",
    Filters: "تصفية",
    Documents: "المستندات", "Browse and manage files shared by your clients.": "تصفح الملفات التي يشاركها عملاؤك وأدرها.",
    "Filter documents by client": "تصفية المستندات حسب العميل", "Filter documents by category": "تصفية المستندات حسب الفئة",
    "Files submitted to your workspace will appear here.": "ستظهر هنا الملفات المرسلة إلى مساحة عملك.",
    "View client uploads": "عرض ملفات العميل", clients: "العملاء",
    "Client conversations": "محادثات العملاء", "Search conversations...": "ابحث في المحادثات...",
    "Select a conversation": "اختر محادثة", "No messages yet. Send the first message.": "لا توجد رسائل بعد. أرسل أول رسالة.",
    "Write a message...": "اكتب رسالة...", Send: "إرسال", "Could not load messages.": "تعذر تحميل الرسائل.",
    Retry: "إعادة المحاولة",
    "Could not send this message.": "تعذر إرسال الرسالة.", "Could not mark messages as read.": "تعذر تحديد الرسائل كمقروءة.",
    "Could not update this message.": "تعذر تعديل هذه الرسالة.", "Could not delete this message.": "تعذر حذف هذه الرسالة.",
    "Pinned messages": "الرسائل المثبتة", "Replace oldest pin?": "استبدال أقدم رسالة مثبتة؟", "Your pin will replace the oldest one.": "سيحل التثبيت الجديد محل أقدم رسالة مثبتة.", "Next pinned message": "الرسالة المثبتة التالية", "Jump to pinned message": "الانتقال إلى الرسالة المثبتة",
    "You pinned a message.": "لقد ثبّت رسالة.", "pinned a message.": "ثبّت رسالة.", "A participant": "أحد المشاركين",
    "Persistent pin notifications require Supabase migration 20261212000000_pinned_message_system_events.sql.": "تتطلب إشعارات التثبيت الدائمة ترحيل Supabase 20261212000000_pinned_message_system_events.sql.",
    "Delete this message?": "هل تريد حذف هذه الرسالة؟", "Confirm delete?": "تأكيد الحذف؟", "Confirm delete message": "تأكيد حذف الرسالة",
    "Message actions": "إجراءات الرسالة", "Reply, forward, and pin require the latest Supabase Messages migration.": "تتطلب ميزات الرد وإعادة التوجيه والتثبيت أحدث ترحيل لرسائل Supabase.", "Message info": "معلومات الرسالة", Reply: "رد", Copy: "نسخ", Forward: "إعادة توجيه", Pin: "تثبيت", Unpin: "إلغاء التثبيت", Pinned: "مثبتة", "Forwarded message": "رسالة معاد توجيهها", "Replying to": "رد على", Read: "مقروء", "Not read": "غير مقروء", "Read by client": "قرأها العميل", "Read by you": "قرأتها", "Not read yet": "لم تُقرأ بعد", "Forward to": "إعادة التوجيه إلى", "Choose a client": "اختر عميلاً", Copied: "تم النسخ", Forwarded: "تمت إعادة التوجيه", "Sent at": "أُرسلت في", "Read at": "قُرئت في", "Original message unavailable": "الرسالة الأصلية غير متاحة",
    "Edit message": "تعديل الرسالة", "Editing message": "تعديل الرسالة", "Cancel editing": "إلغاء التعديل", "(edited)": "(تم التعديل)", "Delete message": "حذف الرسالة",
    Edit: "تعديل", Save: "حفظ", "Saving…": "جارٍ الحفظ…", "Deleting…": "جارٍ الحذف…",
    "Messages must be 4,000 characters or fewer.": "يجب ألا تتجاوز الرسائل 4000 حرف.",
    All: "الكل", "All Clients": "كل العملاء", "Bank Statements": "كشوف الحسابات",
    Invoices: "الفواتير", "Tax Forms": "النماذج الضريبية", Payroll: "الرواتب", Receipts: "الإيصالات", Other: "أخرى",
    "Search documents...": "ابحث عن المستندات...", "Upload document": "رفع مستند",
    "New document type...": "نوع مستند جديد...",
    Add: "إضافة", "This document type already exists.": "نوع المستند هذا موجود بالفعل.",
    "Document types": "أنواع المستندات", "Document Types": "أنواع المستندات", "Added document types": "الأنواع المضافة", "Assign to Accountant": "تعيين لمحاسب", "Match by client email automatically": "الربط تلقائياً عبر البريد الإلكتروني", "Manage Accountants": "إدارة المحاسبين",
    "Add type": "إضافة نوع", "Add document type": "إضافة نوع مستند",
    "Delete document type": "حذف نوع المستند", "Delete type": "حذف النوع",
    "Use type": "استخدام النوع", document: "مستند", "Type name": "اسم النوع",
    Description: "الوصف", Optional: "اختياري", "Custom document type.": "نوع مستند مخصص.",
    "e.g. Balance sheet": "مثال: الميزانية العمومية", "e.g. Annual balance sheet and notes.": "مثال: الميزانية المالية السنوية والملاحق.",
    "Create and manage document types for your client requests and uploads.": "أنشئ وأدر أنواع المستندات لطلبات وملفات عملائك.",
    "Add a new document type for your requests and uploads.": "أضف نوع مستند جديداً لطلباتك ومرفوعات العملاء.",
    "Existing uploaded files will remain accessible under All.": "ستظل الملفات المرفوعة مسبقاً متاحة ضمن الكل.",
    "No document types yet. Click Add type to create one.": "لا توجد أنواع مستندات بعد. انقر على إضافة نوع لإنشاء واحد.",
    "Monthly bank account statements and transaction summaries.": "كشوف الحسابات البنكية الشهرية وملخصات المعاملات.",
    "Sales invoices, supplier bills, and credit notes.": "فواتير المبيعات وفواتير الموردين وإشعارات الدائن.",
    "Tax declarations, filings, and official tax notices.": "الإقرارات الضريبية والتصريحات والإشعارات الرسمية.",
    "Employee payslips, timesheets, and social contributions.": "كشوف رواتب الموظفين وسجلات الدوام والاشتراكات.",
    "Expense receipts, proof of payment, and petty cash.": "إيصالات المصاريف وإثباتات الدفع والنثرية.",
    "Additional supporting documents and miscellaneous files.": "مستندات داعمة إضافية وملفات متنوعة.",
    "Select a client": "اختر عميلاً", "No documents found": "لم يتم العثور على مستندات",
    "Could not load documents.": "تعذر تحميل المستندات.", "Document uploaded successfully.": "تم رفع المستند بنجاح.",
    "Share Document": "مشاركة المستند",
    "Secure Sharing": "مشاركة آمنة",
    "Share securely with the company manager.": "شارك بأمان مع مدير الشركة.",
    "Send via email": "إرسال عبر البريد الإلكتروني",
    "Send the original document file from CountaDocs to any email address.": "أرسل ملف المستند الأصلي من CountaDocs إلى أي عنوان بريد إلكتروني.",
    "Enter manager's email (e.g. manager@company.com)": "أدخل بريد المدير (مثال: manager@company.com)",
    "Send via WhatsApp": "إرسال عبر واتساب",
    "Opens WhatsApp with a secure link.": "يفتح واتساب مع رابط آمن.",
    "Enter phone number (e.g. +213 ...)": "أدخل رقم الهاتف (مثال: +213 ...)",
    "Enter a valid phone number.": "أدخل رقم هاتف صالحًا.",
    "Provider:": "المزوّد:",
    "Remember my choice": "تذكّر اختياري",
    "Could not save your email provider preference.": "تعذّر حفظ تفضيل مزوّد البريد الإلكتروني.",
    "Email sent successfully!": "تم إرسال البريد الإلكتروني بنجاح!",
    "Sending...": "جارٍ الإرسال...",
    "Could not confirm the email request. Check before retrying.": "تعذّر تأكيد طلب البريد الإلكتروني. تحقق قبل إعادة المحاولة.",
    "Could not send this email.": "تعذر إرسال هذا البريد الإلكتروني.",
    "The document was downloaded. Attach it in the WhatsApp chat.": "تم تنزيل المستند. أرفقه في محادثة واتساب.",
    "Choose the WhatsApp contact in the share panel to send the attached document.": "اختر جهة اتصال واتساب من لوحة المشاركة لإرسال المستند المرفق.",
    "Sign in again to share this document.": "سجل الدخول مجددًا لمشاركة هذا المستند.",
    "Copy secure link": "نسخ الرابط الآمن",
    "Copy view-only link to paste into messages or email.": "انسخ رابط العرض فقط للصقه في الرسائل أو البريد الإلكتروني.",
    "Hello, please review the document": "مرحبًا، يُرجى مراجعة المستند",
    "via this secure link:": "عبر هذا الرابط الآمن:",
    "Secure links expire in 7 days.": "تنتهي صلاحية الروابط الآمنة خلال سبعة أيام.",
    "Secure link is still being prepared.": "جارٍ إعداد الرابط الآمن.",
    "Could not copy the secure link.": "تعذر نسخ الرابط الآمن.",
    "Could not create the secure share link.": "تعذر إنشاء رابط المشاركة الآمن.",
    "Copied!": "تم النسخ!",
    Done: "تم",
    Uploads: "الملفات", Share: "مشاركة", Delete: "حذف", "Delete client": "حذف العميل",
    "Are you sure you want to delete": "هل أنت متأكد من حذف",
    "This will also permanently remove all their uploaded documents.": "سيؤدي هذا أيضاً إلى حذف جميع مستنداته المرفوعة نهائياً.",
    "You are all caught up!": "أنت على اطلاع بكل جديد!", "Loading notifications…": "جارٍ تحميل الإشعارات…",
    "Loading documents…": "جارٍ تحميل المستندات…",
    "Workspace uploads will show here.": "ستظهر الملفات المرفوعة إلى مساحة عملك هنا.",
    "New document received": "تم استلام مستند جديد",
    "The clients uploads will appear here.": "ستظهر هنا ملفات العملاء.", "YOUR ACCOUNTING WORKSPACE": "مساحة عملك المحاسبية",
    "Good morning": "صباح الخير", "Good afternoon": "مساء الخير", "Good evening": "مساء الخير", "Here’s what’s happening with your client documents.": "إليك آخر المستجدات المتعلقة بمستندات عملائك.",
    "New request": "طلب جديد", "Workspace overview": "نظرة عامة على مساحة العمل", "Active requests": "الطلبات النشطة",
    "from last month": "مقارنة بالشهر الماضي", "Pending uploads": "المستندات بانتظار الرفع", Across: "لدى",
    "4 clients": "4 عملاء", "Documents received": "المستندات المستلمة", "this month": "هذا الشهر",
    "Waiting on clients": "بانتظار العملاء", "Needs your attention": "تتطلب اهتمامك", "No uploads yet": "لا توجد ملفات مرفوعة بعد", "Awaiting first upload": "بانتظار أول ملف", "All clients up to date": "جميع العملاء محدّثون", From: "من", client: "عميل", "Client document requests": "طلبات مستندات العملاء",
    "Keep your client work moving forward.": "تابع إنجاز الأعمال الخاصة بعملائك.", "View all": "عرض الكل",
    "Document activity": "نشاط المستندات", "Nudge sent": "تم إرسال التذكير",
    "Documents submitted": "تم إرسال المستندات", "Deadline set": "تم تحديد الموعد النهائي", Overdue: "متأخر", Due: "الاستحقاق",
    "Awaiting client action": "بانتظار إجراء العميل", "complete": "مكتمل", "More options for": "خيارات إضافية لـ",
    "Open": "فتح", "No requests match": "لا توجد طلبات تطابق", "No active client requests yet.": "لا توجد طلبات عملاء نشطة حالياً.", "Review file": "مراجعة الملف",
    "No uploads match": "لا توجد مستندات تطابق", "Showing": "عرض", "active requests": "طلبات نشطة",
    "recent uploads": "ملفات مرفوعة حديثاً", "See all activity": "عرض كل الأنشطة", "Recent activity": "النشاط الأخير",
    "The latest updates from your workspace.": "أحدث التحديثات في مساحة عملك.", "More activity options": "المزيد من خيارات النشاط",
    "uploaded": "رفع", "Uploaded by": "تم الرفع بواسطة", "12 minutes ago": "قبل 12 دقيقة", "Reminder sent to": "تم إرسال تذكير إلى",
    "1 hour ago": "قبل ساعة", "completed": "أكمل", "Payroll documents": "مستندات الرواتب", Yesterday: "أمس",
    "Set up a request template once and reuse it for every client.": "أنشئ قالب طلب مرة واحدة وأعد استخدامه مع كل عميل.",
    "Explore templates": "استكشف القوالب", "YOUR WORKSPACE": "مساحة عملك", "Manage your client relationships and their documents.": "أدر علاقات العملاء ومستنداتهم.",
    "Your clients": "عملاؤك", "client workspaces": "مساحات العملاء", request: "طلب", requests: "طلبات",
    "active request": "طلب نشط",
    "SAVE TIME ON REPEAT WORK": "وفّر وقت المهام المتكررة", "Request templates": "قوالب الطلبات",
    "Start with a template and tailor document requests to each client.": "ابدأ بقالب وعدّل طلبات المستندات لكل عميل.",
    "Use template": "استخدم القالب", "WORKSPACE PREFERENCES": "تفضيلات مساحة العمل",
    "Manage your CountaDocs workspace and profile.": "أدر مساحة عملك وملفك الشخصي في CountaDocs.", "Workspace profile": "ملف مساحة العمل",
    "Your accounting practice details.": "تفاصيل مكتب المحاسبة الخاص بك.", "Workspace name": "اسم مساحة العمل",
    "Enter your workspace name": "أدخل اسم مساحة العمل",
    "Workspace name saved in this demo.": "تم حفظ اسم مساحة العمل في هذه النسخة التجريبية.",
    "Owner name": "اسم المدير", "Email address": "البريد الإلكتروني", "Save changes": "حفظ التغييرات",
    "Changes saved": "تم حفظ التغييرات", "Simple, secure client document collection.": "جمع مستندات العملاء بسهولة وأمان.",
    "Create a document request": "إنشاء طلب مستندات", "Choose a client and the documents you need from them.": "اختر عميلاً والمستندات التي تحتاجها منه.",
    "Client name": "اسم العميل", "e.g. Acme Accounting": "مثال: شركة المحاسبة", "Request template": "قالب الطلب",
    "Choose a template...": "اختر قالباً...", "Custom document request": "طلب مستندات مخصص",
    "Enter a client name and choose a request type.": "أدخل اسم العميل واختر نوع الطلب.",
    Cancel: "إلغاء", Continue: "متابعة", "Create request": "إنشاء الطلب",
    "Client records are saved to your workspace account.": "تُحفظ سجلات العملاء في مساحة العمل الخاصة بك.",
    "Close dialog": "إغلاق", "View": "عرض",
    "Open profile settings": "فتح إعدادات الملف الشخصي", active: "نشط",
    "Bank statement": "كشف حساب بنكي",
    "Expense receipts": "إيصالات المصاريف", "Today, 10:42 AM": "اليوم، 10:42 صباحاً",
    "Today, 09:18 AM": "اليوم، 9:18 صباحاً", "Yesterday, 04:35 PM": "أمس، 4:35 مساءً",
    "Monthly bookkeeping": "مسك الدفاتر الشهري", "Year-End Tax": "الإقرار الضريبي السنوي",
    "Monthly Payroll": "الرواتب الشهرية", "New Client Onboarding": "إعداد عميل جديد",
    "Year-end tax preparation": "إعداد الضرائب السنوية", "Monthly payroll": "إدارة الرواتب الشهرية",
    "New client onboarding": "إعداد عميل جديد", "Bank statements, receipts, invoices, and expense reports.": "كشوف الحساب والإيصالات والفواتير وتقارير المصاريف.",
    "Financial statements, tax forms, and supporting records.": "البيانات المالية والنماذج الضريبية والسجلات الداعمة.",
    "Timesheets, payroll changes, and employee records.": "سجلات الدوام وتعديلات الرواتب وملفات الموظفين.",
    "Gather the essentials to get a new client set up.": "اجمع المستندات الأساسية لبدء العمل مع عميل جديد.",
    "Client full name": "الاسم الكامل للعميل", "Company name": "اسم الشركة",
    "Edit client details": "تعديل بيانات العميل", "Update the client’s contact and document information.": "حدّث معلومات الاتصال والمستندات الخاصة بالعميل.",
    "Save client details": "حفظ بيانات العميل", "Client details saved.": "تم حفظ بيانات العميل.",
    "e.g. Amine Benali": "مثال: أمين بن علي", "e.g. ACME Accounting": "مثال: مكتب المحاسبة",
    "name@company.com": "name@company.com", "e.g. +213 555 01 23 45": "مثال: ‎+213 555 01 23 45",
    "Phone number": "رقم الهاتف", "Country code": "رمز الدولة",
    "Enter a valid phone number for the selected country.": "أدخل رقم هاتف صحيحاً للدولة المحددة.",
    "Choose a country code, or paste an international number to detect it automatically.": "اختر رمز الدولة أو الصق رقماً دولياً ليتم التعرف على الدولة تلقائياً.",
    "Search countries": "ابحث عن دولة",
    "No countries found": "لم يتم العثور على دول",
    "Document set": "مجموعة المستندات",
    "Choose a document set...": "اختر مجموعة المستندات...",
    "Register client & create request": "تسجيل العميل وإنشاء الطلب",
    "Enter the client’s name, company, a valid email, phone, and document set.": "أدخل اسم العميل والشركة وبريداً إلكترونياً صحيحاً ورقم الهاتف ومجموعة المستندات.",
    "A client with this email is already registered.": "يوجد عميل مسجل بالفعل بهذا البريد الإلكتروني.",
    "The client database has not been set up yet. In Supabase SQL Editor, run the client notifications migration, then reload this page.": "لم يتم إعداد قاعدة بيانات العملاء بعد. شغّل ترحيل إشعارات العملاء في محرر SQL لدى Supabase، ثم أعد تحميل الصفحة.",
    Nudge: "تذكير", "Nudge queued": "التذكير قيد الانتظار",
    Deadline: "الموعد النهائي", "Deadline Timer": "مؤقت الموعد النهائي", "Deadline Tracker": "متتبع الموعد النهائي", "On time": "في الوقت المحدد", "View Tracker": "عرض المتتبع", "Hide Tracker": "إخفاء المتتبع", "Close countdown": "إغلاق العد التنازلي", "Before deadline": "قبل الموعد النهائي", "Time remaining": "الوقت المتبقي", "Time overdue": "مدة التأخير", "Overdue by": "متأخر بمقدار", "Ends on": "ينتهي في", "Preview after deadline": "معاينة ما بعد الموعد النهائي", "The countdown automatically switches to overdue tracking when the deadline passes.": "ينتقل العد التنازلي تلقائياً إلى تتبع التأخير عند تجاوز الموعد النهائي.", remaining: "متبقي", Hours: "ساعات", Minutes: "دقائق", Seconds: "ثوانٍ", "Set submission deadline": "تحديد الموعد النهائي للتسليم",
    "Submission deadline": "الموعد النهائي للتسليم",
    "Due date": "تاريخ الاستحقاق", "Due time": "وقت الاستحقاق", "Current deadline:": "الموعد النهائي الحالي:", "Selected deadline:": "الموعد النهائي المحدد:",
    Hour: "الساعة", Minute: "الدقيقة",
    "Set Deadline": "تحديد الموعد النهائي", "Update Deadline": "تحديث الموعد النهائي",
    "Remove deadline": "إزالة الموعد النهائي", "Are you sure you want to remove this deadline?": "هل تريد بالتأكيد إزالة هذا الموعد النهائي؟", OK: "موافق",
    "Deadline set.": "تم تحديد الموعد النهائي.", "Deadline removed.": "تمت إزالة الموعد النهائي.",
    "Deadline set and push notification sent to the client.": "تم تحديد الموعد النهائي وإرسال إشعار الدفع إلى العميل.",
    "Deadline set. Saved in-app notice; push delivery will activate once the client enables notifications in the app.": "تم تحديد الموعد النهائي وحفظ التنبيه داخل التطبيق؛ ستصل إشعارات الدفع فور تفعيلها من العميل.",
    "Deadline set, but push notification delivery failed.": "تم تحديد الموعد النهائي، لكن تعذر إرسال إشعار الدفع.",
    "Choose a future date and time for the deadline.": "اختر تاريخاً ووقتاً في المستقبل للموعد النهائي.",
    "Sign in again to set a deadline.": "سجّل الدخول مجدداً لتحديد الموعد النهائي.",
    "Could not save this deadline.": "تعذر حفظ الموعد النهائي.",
    "The deadline notification could not be sent.": "تعذر إرسال إشعار الموعد النهائي.",
    "This sample client is not connected to notifications. Add a real client record first.": "هذا العميل التجريبي غير متصل بالإشعارات. أضف سجلاً حقيقياً للعميل أولاً.",
    "Push alerts go to clients who sign in to the CountaDocs phone app with this verified email.": "تصل إشعارات الدفع إلى العملاء الذين يسجلون الدخول إلى تطبيق CountaDocs بهذا البريد الإلكتروني المؤكد.",
    "Messages and push alerts are available in the website and client app.": "تتوفر الرسائل والإشعارات في الموقع وتطبيق العميل.",
    "No clients yet. Add your first client with New request.": "لا يوجد عملاء بعد. أضف أول عميل باستخدام طلب جديد.",
    "Enter the phone number in international format, for example +213 555 01 23 45.": "أدخل رقم الهاتف بالصيغة الدولية، مثال ‎+213 555 01 23 45.",
    "Could not load client records.": "تعذر تحميل سجلات العملاء.",
    "Clients are available; deadlines require Supabase migration 20261208000000_client_submission_deadlines.sql.": "العملاء متاحون؛ تتطلب المواعيد النهائية ترحيل Supabase 20261208000000_client_submission_deadlines.sql.",
    "Could not load notifications because client records failed to load.": "تعذر تحميل الإشعارات بسبب تعذر تحميل سجلات العملاء.",
    "Could not load messages because client records failed to load.": "تعذر تحميل الرسائل بسبب تعذر تحميل سجلات العملاء.",
    "Sign in again to load your clients.": "سجّل الدخول مرة أخرى لتحميل العملاء.",
    "The database returned invalid client records.": "أعادت قاعدة البيانات سجلات عملاء غير صالحة.",
    "Sign in again to add a client.": "سجّل الدخول مرة أخرى لإضافة عميل.",
    "Sign in again to delete this client.": "سجّل الدخول مرة أخرى لحذف هذا العميل.",
    "Could not delete the client record.": "تعذر حذف سجل العميل.",
    "Saving the client timed out. Check the client list before retrying.": "انتهت مهلة حفظ العميل. تحقق من قائمة العملاء قبل إعادة المحاولة.",
    "Accountant reminder": "تذكير من المحاسب", "New client and request": "عميل جديد وطلب",
    "No clients match": "لا يوجد عملاء يطابقون",
    "Bookkeeping, tax documents, and client requests—organized in one calm workspace.": "المحاسبة والوثائق الضريبية وطلبات العملاء، منظمة في مساحة عمل واحدة.",
    "Less paperwork. More peace of mind.": "أوراق أقل. راحة بال أكثر.",
    "Your work,": "عملك،",
    "beautifully in order.": "منظم بكل سهولة.",
    "Collect the papers, receipts, and tax documents your clients need to send—with a clear place for everything.": "اجمع الأوراق والإيصالات والوثائق الضريبية من عملائك، واجعل لكل شيء مكاناً واضحاً.",
    "Get started": "ابدأ الآن", "Sign in": "تسجيل الدخول",
    "Everything your paperwork needs.": "كل ما تحتاجه مستنداتك.",
    "Documents without the digging": "اعثر على مستنداتك بسهولة",
    "Keep tax forms, receipts, and statements together for each client.": "احتفظ بالنماذج الضريبية والإيصالات والكشوف معاً لكل عميل.",
    "Gentle client follow-ups": "متابعة العملاء بسهولة",
    "See what’s missing and nudge clients when documents are due.": "اعرف المستندات الناقصة وذكّر العملاء عند الحاجة.",
    "A clear picture of every task": "رؤية واضحة لكل مهمة",
    "Track tax prep, bookkeeping, and payroll requests at a glance.": "تابع الضرائب والمحاسبة والرواتب بنظرة واحدة.",
    "Simple client document management": "إدارة بسيطة لمستندات العملاء",
    "Access your workspace": "الدخول إلى مساحة عملك",
    "Enter your email and we’ll send you a 6-digit verification code.": "أدخل بريدك الإلكتروني وسنرسل لك رمز تحقق مكوناً من 6 أرقام.",
    "A six-digit code has been requested. Check your inbox and spam folder.": "تم طلب رمز مكون من 6 أرقام. تحقق من صندوق الوارد والبريد غير المرغوب فيه.",
    "Existing account found. A sign-in code was sent to your email.": "هذا الحساب موجود بالفعل. تم إرسال رمز تسجيل الدخول إلى بريدك الإلكتروني.",
    "This email is not authorized for manager access. Contact your administrator.": "هذا البريد الإلكتروني غير مصرح له بالوصول كمدير. تواصل مع المسؤول.",
    "Could not verify manager access. Please try again.": "تعذر التحقق من صلاحية وصول المدير. حاول مرة أخرى.",
    "Could not send the verification code. Please try again later.": "تعذر إرسال رمز التحقق. حاول مرة أخرى لاحقاً.",
    "Manage manager accounts": "إدارة حسابات المديرين",
    "Enter the 6-digit code sent to your email.": "أدخل الرمز المكون من 6 أرقام المرسل إلى بريدك الإلكتروني.",
    "A 6-digit verification code has been sent to your email.": "تم إرسال رمز تحقق مكون من 6 أرقام إلى بريدك الإلكتروني.",
    "Account creation is disabled. Please contact support.": "إنشاء الحسابات معطّل حالياً. يرجى التواصل مع الدعم.",
    "Invalid or expired 6-digit code. Please check and try again.": "رمز التحقق المكون من 6 أرقام غير صحيح أو منتهي الصلاحية. حاول مرة أخرى.",
    "6-digit verification code": "رمز التحقق (6 أرقام)",
    "Change email": "تغيير البريد الإلكتروني",
    "Check your inbox or spam folder. Only the newest code works.": "تحقق من صندوق الوارد أو الرسائل غير المرغوب فيها. الرمز الأحدث فقط هو الصالح.",
    "Resend code": "إعادة إرسال الرمز",
    "Resend in": "إعادة الإرسال خلال",
    "Send 6-digit code": "إرسال رمز من 6 أرقام",
    "Choose your role": "اختر دورك",
    Manager: "مدير",
    Accountant: "محاسب",
    "Create and manage a workspace": "إنشاء مساحة عمل وإدارتها",
    "Join a manager workspace": "الانضمام إلى مساحة عمل مدير",
    "GET STARTED": "ابدأ الآن",
    "How will you use CountaDocs?": "كيف ستستخدم CountaDocs؟",
    "Choose your role to continue.": "اختر دورك للمتابعة.",
    "Create and manage a workspace. Choose a manager plan to continue.": "أنشئ مساحة عمل وأدرها. اختر خطة المدير للمتابعة.",
    "Continue to plans": "متابعة إلى الخطط",
    "Join a manager workspace. No separate subscription is needed.": "انضم إلى مساحة عمل المدير. لا تحتاج إلى اشتراك منفصل.",
    "Continue to sign in": "متابعة إلى تسجيل الدخول",
    "Back to role selection": "العودة إلى اختيار الدور",
    "Verify and continue": "تحقق وتابع",
    "Client Access Password & QR Code": "كلمة مرور الوصول ورمز QR للعملاء",
    "Permanent credentials for your clients to enter or scan in the CountaDocs app. They never expire.": "بيانات دخول دائمة لعملائك لإدخالها أو مسحها في تطبيق CountaDocs. لا تنتهي صلاحيتها أبداً.",
    "Access Code / Password": "رمز الدخول / كلمة المرور",
    "Permanent · Never expires": "دائم · لا ينتهي أبداً",
    "Download QR": "تنزيل QR",
    Regenerate: "إعادة إنشاء",
    "Generating...": "جارٍ الإنشاء...",
    "Previous codes remain active forever.": "تبقى الرموز السابقة نشطة للأبد.",
    "Sign in to your accounting workspace.": "سجّل الدخول إلى مساحة عملك المحاسبية.",
    "Enter your email and we’ll send a sign-up link to create your account.": "أدخل بريدك الإلكتروني وسنرسل لك رابطاً لإنشاء حسابك.",
    "A sign-up link is on its way. Check your email to finish creating your account.": "تم إرسال رابط التسجيل. تحقق من بريدك لإكمال إنشاء الحساب.",
    "Email me a sign-up link": "أرسل رابط التسجيل إلى بريدي",
    "Continue with Google": "المتابعة باستخدام Google",
    "Sign up with Google": "إنشاء حساب باستخدام Google",
    "Choose a Google account": "اختر حساب Google",
    "or continue with": "أو تابع باستخدام",
    "Or continue with email": "أو تابع باستخدام البريد الإلكتروني",
    Email: "البريد الإلكتروني",
    "Continue with email": "المتابعة بالبريد الإلكتروني",
    Password: "كلمة المرور", "Forgot your password?": "هل نسيت كلمة المرور؟",
    "Please enter user@domain.com": "أدخل user@domain.com",
    "Enter a valid email address.": "أدخل عنوان بريد إلكتروني صالحاً.",
    "At least 6 characters, 1 number, 1 symbol. Examples: .   ,   @   /": "6 أحرف على الأقل، رقم واحد، ورمز واحد. أمثلة: .   ,   @   /",
    "Create account": "إنشاء حساب", "Back to home": "العودة للرئيسية",
    "Google sign-in is not connected yet.": "تسجيل الدخول عبر Google غير متاح حالياً.",
    "Authentication is powered by Supabase.": "تتم المصادقة عبر Supabase.",
    "Google account": "حساب Google",
    "Email account": "حساب البريد الإلكتروني",
    "Supabase isn’t configured. Add the project URL and publishable key to .env.local, then restart the app.": "لم يتم إعداد Supabase. أضف رابط المشروع والمفتاح العام إلى .env.local ثم أعد تشغيل التطبيق.",
    "Check your email for a confirmation link before signing in.": "تحقق من بريدك الإلكتروني واضغط على رابط التأكيد قبل تسجيل الدخول.",
    "Account created, but you’re not signed in yet. Try signing in.": "تم إنشاء الحساب، لكنك لم تسجل الدخول بعد. حاول تسجيل الدخول.",
    "This email is already registered. Please sign in to access your account.": "هذا البريد الإلكتروني مسجل بالفعل. يرجى تسجيل الدخول للوصول إلى حسابك.",
    "Email already Exists": "البريد الإلكتروني موجود بالفعل",
    "Wrong password": "كلمة المرور غير صحيحة",
    "Show password": "إظهار كلمة المرور",
    "Hide password": "إخفاء كلمة المرور",
    "Password reset link sent. Check your email.": "تم إرسال رابط إعادة تعيين كلمة المرور. تحقق من بريدك.",
    "Sign out": "تسجيل الخروج",
    "Authentication request failed. Please try again.": "فشل طلب المصادقة. حاول مرة أخرى.",
    "Google sign-in is configured in your Supabase project, but could not start.": "تم إعداد Google في مشروع Supabase لكن تعذر بدء تسجيل الدخول.",
    "Enter your email address first.": "أدخل بريدك الإلكتروني أولاً.",
    "Set a new password": "عيّن كلمة مرور جديدة",
    "Choose a new password.": "اختر كلمة مرور جديدة.",
    "Password updated successfully.": "تم تحديث كلمة المرور بنجاح.",
    "Please wait…": "يرجى الانتظار…",
    "Code verification timed out. Try again.": "انتهت مهلة التحقق من الرمز. حاول مرة أخرى.",
    "Add a recovery phone number in Settings after you sign in.": "أضف رقم هاتف للاسترداد من الإعدادات بعد تسجيل الدخول.",
    "Password recovery isn’t connected in this demo yet.": "استرداد كلمة المرور غير متاح في هذه النسخة التجريبية بعد.",
    "Recovery phone number": "رقم هاتف الاسترداد",
    "Recovery information is demo-only and isn’t connected to account recovery yet.": "معلومات الاسترداد تجريبية فقط ولم تُربط باسترداد الحساب بعد.",
    "Recovery phone saved in this demo.": "تم حفظ رقم الاسترداد في هذه النسخة التجريبية.",
    "Secure document collection for accounting teams.": "جمع آمن للمستندات لفرق المحاسبة.",
    "Simple client accounting": "محاسبة العملاء بسهولة",
    "Built for accountants and their clients": "مصمم للمحاسبين وعملائهم",
    "Every document, accounted for.": "كل مستند في مكانه.",
    "Tax forms · receipts · statements": "نماذج ضريبية · إيصالات · كشوفات",
    "TAX READY": "جاهز للضرائب",
    BOOKKEEPING: "مسك الدفاتر",
    "BUILT FOR THE WORK BEHIND THE NUMBERS": "مصمم للأعمال التي تقف وراء الأرقام",
    "Tax forms · Receipts · Statements": "نماذج ضريبية · إيصالات · كشوفات",
    "Illustration of accounting papers, receipts, and tax documents": "رسم توضيحي لمستندات محاسبية وإيصالات ووثائق ضريبية",
    "COUNTADOCS · YOUR ACCOUNTING WORKSPACE": "COUNTADOCS · مساحة عملك المحاسبية",
    "Choose a plan for your practice": "اختر خطة لمكتبك",
    "Simple pricing for calmer client work.": "أسعار بسيطة لإدارة عملائك بسهولة.",
    "MONTHLY": "شهري",
    "YEARLY": "سنوي",
    "Save 17%": "وفّر 17٪",
    "per month": "شهرياً",
    "per year": "سنوياً",
    Starter: "الأساسية",
    Pro: "الاحترافية",
    "7-day free trial": "تجربة مجانية لمدة 7 أيام",
    "Best value": "أفضل قيمة",
    "Start free trial": "ابدأ التجربة المجانية",
    "Choose Pro": "اختر الاحترافية",
    "Up to 10 client workspaces": "حتى 10 مساحات للعملاء",
    "Unlimited client workspaces": "مساحات عملاء غير محدودة",
    "Document requests and secure uploads": "طلبات المستندات والرفع الآمن",
    "Email and phone client reminders": "تذكيرات العملاء عبر البريد والهاتف",
    "Reusable accounting templates": "قوالب محاسبية قابلة لإعادة الاستخدام",
    "Priority support and team access": "دعم ذو أولوية وإمكانية وصول الفريق",
    "Plan & payment": "الخطة والدفع",
    "Select a plan, then review payment setup.": "اختر خطة ثم راجع إعداد الدفع.",
    "Continue to payment": "المتابعة إلى الدفع",
    "Payment method": "طريقة الدفع",
    "Set up your card": "إعداد بطاقتك",
    "Payment setup preview": "معاينة إعداد الدفع",
    "Card payment is not enabled yet. These fields are a preview only; do not enter real card details.": "الدفع بالبطاقة غير مفعّل بعد. هذه الحقول للمعاينة فقط؛ لا تدخل بيانات بطاقة حقيقية.",
    "Card number": "رقم البطاقة",
    "Expiry date": "تاريخ الانتهاء",
    "Security code": "رمز الأمان",
    "First name": "الاسم الأول",
    "Last name": "اسم العائلة",
    "Common card and local payment brands": "البطاقات ووسائل الدفع المحلية الشائعة",
    "Displayed as examples only. Actual methods depend on the payment provider configured for CountaDocs.": "للعرض فقط. تعتمد وسائل الدفع الفعلية على مزود الدفع الذي سيتم إعداده في CountaDocs.",
    "Your selection": "اختيارك",
    "Change plan": "تغيير الخطة",
    "Continue to account creation": "المتابعة لإنشاء الحساب",
    "No payment will be collected in this demo.": "لن يتم تحصيل أي مبلغ في هذه النسخة التجريبية.",
    "Step 1 · Choose a plan": "الخطوة 1 · اختر خطة",
    "Step 2 · Payment setup": "الخطوة 2 · إعداد الدفع",
    "Step 3 · Create account": "الخطوة 3 · إنشاء حساب",
    "Back to plans": "العودة إلى الخطط",
    "Included in every plan": "مشمول في جميع الخطط",
    "For growing practices": "للمكاتب المحاسبية النامية",
    "For independent practices": "للمكاتب المحاسبية المستقلة",
    "Billed annually": "الفوترة سنوية",
    "Demo pricing only. No subscription is started and no payment is collected.": "الأسعار تجريبية فقط. لن يتم تفعيل اشتراك أو تحصيل أي دفعة.",
    "Review your plan and payment setup.": "راجع خطتك وإعداد الدفع.",
    "Skip for now (demo)": "تخطَّ الآن (تجريبي)",
    "Card payment": "الدفع بالبطاقة",
    "Billing period": "فترة الفوترة",
    "Account owner": "مالك الحساب",
    "Secure payment by Chargily": "دفع آمن عبر Chargily",
    "You will be redirected to Chargily’s secure page to pay with CIB or Edahabia.": "ستتم إعادة توجيهك إلى صفحة Chargily الآمنة للدفع عبر CIB أو الذهبية.",
    "Your card details are entered on Chargily’s page and never touch CountaDocs.": "تُدخل بيانات بطاقتك في صفحة Chargily ولا تمر عبر CountaDocs أبداً.",
    "You won’t be charged until you confirm on the payment page.": "لن يتم خصم أي مبلغ حتى تؤكد الدفع في صفحة الدفع.",
    "Could not start the payment. Please try again.": "تعذر بدء الدفع. حاول مرة أخرى.",
    "Network error. Please check your connection and try again.": "خطأ في الشبكة. تحقق من اتصالك وحاول مرة أخرى.",
    "After payment, create an account or sign in with the email you want to use. Your plan links automatically once Chargily verifies payment.": "بعد الدفع، أنشئ حساباً أو سجّل الدخول باستخدام البريد الإلكتروني الذي تريده. سيتم ربط خطتك تلقائياً بعد أن تتحقق Chargily من الدفع.",
    "Payment failed or was cancelled. Please try again.": "فشل الدفع أو تم إلغاؤه. حاول مرة أخرى.",
    "Back to workspace": "العودة إلى مساحة العمل",
    "Confirm & Pay": "تأكيد واشتراك",
    "Review your plan and proceed to secure payment.": "راجع خطتك وتابع لإتمام الدفع الآمن.",
    "Payment Method": "طريقة الدفع",
    "Choose how you want to pay": "اختر طريقة الدفع المناسبة لك",
    "National": "محلي (الجزائر)",
    "International": "دولي",
    "Select your Algerian card:": "اختر بطاقتك الجزائرية:",
    "Select your international payment method:": "اختر وسيلة الدفع الدولية:",
    "EDAHABIA": "الذهبية (EDAHABIA)",
    "Edahabia Card": "بطاقة الذهبية",
    "Algérie Poste": "بريد الجزائر",
    "CIB": "CIB",
    "CIB Card": "بطاقة بنكية CIB",
    "Algerian Bank Card": "بطاقة بنكية جزائرية",
    "VISA": "VISA",
    "Visa Card": "بطاقة فيزا (Visa)",
    "Credit or Debit": "بطاقة ائتمان أو خصم",
    "MASTERCARD": "ماستركارد (Mastercard)",
    "Mastercard": "ماستركارد",
    "Apple Pay": "آبل باي (Apple Pay)",
    "Express Checkout": "دفع سريع",
    "You will be securely redirected to Chargily Pay to pay with your selected card.": "ستتم إعادة توجيهك بأمان إلى Chargily Pay للدفع بالبطاقة المحددة.",
    "Payments processed securely via International Gateway (Gammal Tech).": "تتم معالجة الدفع بأمان عبر Gammal Tech.",
    "Your plan activates after Gammal Tech verifies the payment.": "سيتم تفعيل خطتك بعد أن تتحقق Gammal Tech من الدفع.",
    "You will review and authorize the payment on Gammal Tech's secure checkout page.": "ستراجع وتؤكد الدفع على صفحة Gammal Tech الآمنة.",
    "Works with any Edahabia or CIB card": "يعمل مع أي بطاقة ذهبية أو بطاقة بنكية CIB",
    "Protected by Algerian bank SMS OTP verification": "محمي برمز التحقق SMS OTP من البنك",
    "One-time payment for 1 month (no automatic recurring charges)": "دفع لمرة واحدة لمدة شهر (بدون تجديد أو خصم تلقائي)",
    "One-time payment for 1 year (no automatic recurring charges)": "دفع لمرة واحدة لمدة سنة (بدون تجديد أو خصم تلقائي)",
    "Accepts Visa, Mastercard, and Apple Pay": "يقبل بطاقات فيزا، ماستركارد و Apple Pay",
    "Secure international 3D Secure verification": "تحقق أمني دولي 3D Secure",
    "Proceed to payment": "المتابعة إلى الدفع",
    "You will review and authorize the payment on Chargily's secure checkout page.": "ستراجع وتؤكد عملية الدفع في صفحة شارجيلي الآمنة.",
    "You will review and authorize the payment on the secure gateway.": "ستراجع وتؤكد عملية الدفع في بوابة الدفع الآمنة.",
    "After payment, a sign-in code sent to this email confirms it belongs to you and links your plan.": "بعد الدفع، يؤكد رمز تسجيل الدخول المرسل إلى هذا البريد أنه يخصك ويربط خطتك بحسابك.",
    "Your plan activates after Chargily verifies payment.": "سيتم تفعيل خطتك بعد أن تتحقق Chargily من الدفع.",
    "Verifying payment…": "جارٍ التحقق من الدفع…",
    "Chargily Pay": "شارجيلي باي (Chargily Pay)",
    "Secure payment gateway in Algeria": "بوابة دفع إلكتروني آمنة في الجزائر",
    "Supports Carte EDAHABIA (Algérie Poste) and CIB bank cards": "دعم بطاقة الذهبية (بريد الجزائر) والبطاقات البنكية CIB",
    "Secure 256-bit encryption with bank OTP SMS verification": "تشفير آمن 256-bit مع تأكيد الدفع عبر رمز SMS البنكي (OTP)",
    "Pay with Chargily (CIB / EDAHABIA)": "الدفع عبر Chargily (الذهبية / CIB)",
    "Click the button to open Chargily and enter your card details.": "انقر على الزر للمتابعة إلى Chargily وإدخال بيانات بطاقتك.",
    documents: "مستندات",
  },
};

const templates = [
  { title: "Monthly bookkeeping", description: "Bank statements, receipts, invoices, and expense reports.", count: "8 documents", color: "teal" },
  { title: "Year-end tax preparation", description: "Financial statements, tax forms, and supporting records.", count: "12 documents", color: "blue" },
  { title: "Monthly payroll", description: "Timesheets, payroll changes, and employee records.", count: "5 documents", color: "violet" },
  { title: "New client onboarding", description: "Gather the essentials to get a new client set up.", count: "7 documents", color: "amber" },
];

const subscriptionPlans: {
  id: PlanId;
  monthlyPrice: number;
  yearlyPrice: number;
  features: string[];
}[] = [
  {
    id: "starter",
    monthlyPrice: SUBSCRIPTION_PLAN_PRICES_DZD.starter.monthly,
    yearlyPrice: SUBSCRIPTION_PLAN_PRICES_DZD.starter.yearly,
    features: [
      "Up to 10 client workspaces",
      "Document requests and secure uploads",
      "Reusable accounting templates",
    ],
  },
  {
    id: "pro",
    monthlyPrice: SUBSCRIPTION_PLAN_PRICES_DZD.pro.monthly,
    yearlyPrice: SUBSCRIPTION_PLAN_PRICES_DZD.pro.yearly,
    features: [
      "Unlimited client workspaces",
      "Document requests and secure uploads",
      "Email and phone client reminders",
      "Reusable accounting templates",
      "Priority support and team access",
    ],
  },
];

function AlgeriaFlag({ width = 18, height = 13 }: { width?: number; height?: number }) {
  return (
    <svg width={width} height={height} viewBox="0 0 900 600" style={{ borderRadius: "2px", flexShrink: 0, display: "inline-block", verticalAlign: "middle" }} aria-hidden="true">
      <rect width="450" height="600" fill="#006233" />
      <rect x="450" width="450" height="600" fill="#ffffff" />
      <circle cx="450" cy="300" r="150" fill="#d21034" />
      <circle cx="480" cy="300" r="120" fill="#ffffff" />
      <polygon points="450,225 468,278 525,278 478,312 496,365 450,332 404,365 422,312 375,278 432,278" fill="#d21034" />
    </svg>
  );
}

function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const common = { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true as const };
  const paths: Record<string, ReactNode> = {
    dashboard: <><rect x="3" y="3" width="8" height="8" rx="1.5" /><rect x="13" y="3" width="8" height="5" rx="1.5" /><rect x="13" y="10" width="8" height="11" rx="1.5" /><rect x="3" y="13" width="8" height="8" rx="1.5" /></>,
    clients: <><path d="M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="10" cy="7" r="4" /><path d="M20 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" /></>,
    message: <><path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8z" /></>,
    templates: <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6M8 13h8M8 17h8" /></>,
    fileStack: <><path d="M8 3h8l5 5v10a2 2 0 0 1-2 2h-1" /><path d="M16 3v5h5M4 7h8l4 4v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Z" /><path d="M12 7v4h4M5 15h6m-6 3h6" /></>,
    share: <><circle cx="18" cy="5" r="3" /><circle cx="6" cy="12" r="3" /><circle cx="18" cy="19" r="3" /><path d="m8.7 10.7 6.6-4.4m-6.6 7 6.6 4.4" /></>,
    settings: <><circle cx="12" cy="12" r="3" /><path d="m19.4 15 .1.1a1.7 1.7 0 1 1-2.4 2.4l-.1-.1a1.7 1.7 0 0 0-2.9 1.2v.3a1.7 1.7 0 1 1-3.4 0v-.2a1.7 1.7 0 0 0-2.9-1.2l-.1.1a1.7 1.7 0 1 1-2.4-2.4l.1-.1A1.7 1.7 0 0 0 4.2 12H4a1.7 1.7 0 1 1 0-3.4h.2a1.7 1.7 0 0 0 1.2-2.9l-.1-.1a1.7 1.7 0 1 1 2.4-2.4l.1.1a1.7 1.7 0 0 0 2.9-1.2V2a1.7 1.7 0 1 1 3.4 0v.2a1.7 1.7 0 0 0 2.9 1.2l.1-.1a1.7 1.7 0 1 1 2.4 2.4l-.1.1a1.7 1.7 0 0 0 1.2 2.9h.2a1.7 1.7 0 1 1 0 3.4h-.2a1.7 1.7 0 0 0-1.2 2.9Z" /></>,
    nudgeBell: <><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4" /></>,
    search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></>,
    filter: <><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0" /><circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="18" r="2" /></>,
    plus: <><path d="M12 5v14M5 12h14" /></>,
    chevron: <path d="m9 18 6-6-6-6" />,
    chevronDown: <path d="m6 9 6 6 6-6" />,
    info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5m0-8h.01" /></>,
    reply: <><path d="m9 14-4-4 4-4" /><path d="M5 10h8a6 6 0 0 1 6 6v2" /></>,
    copy: <><rect x="8" y="8" width="12" height="13" rx="2" /><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h3" /></>,
    forward: <><path d="m14 4 7 6-7 6v-4h-3a7 7 0 0 0-7 7v1a9 9 0 0 1 9-11h1z" /></>,
    pin: <><path d="m16 3 5 5-4 1-3 3v5l-2 2-2-7-5-5 2-2 7 2 3-3z" /><path d="m3 21 7-7" /></>,
    upload: <><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m17 8-5-5-5 5M12 3v12" /></>,
    more: <><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></>,
    calendar: <><rect x="3" y="4" width="18" height="18" rx="2" /><path d="M16 2v4M8 2v4M3 10h18" /></>,
    clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
    check: <path d="m5 12 4 4L19 6" />,
    close: <><path d="m18 6-12 12M6 6l12 12" /></>,
    pencil: <><path d="m12 20 9-9-4-4-9 9-1 5z" /><path d="m15 7 4 4" /><path d="M20 20h-6" /></>,
    trash: <><path d="M3 6h18M8 6V4h8v2m3 0-1 14H6L5 6m4 4v7m6-7v7" /></>,
    globe: <><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14.5 14.5 0 0 1 0 18M12 3a14.5 14.5 0 0 0 0 18" /></>,
    file: <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6M8 13h8M8 17h5" /></>,
    card: <><rect x="2" y="5" width="20" height="14" rx="2" /><line x1="2" y1="10" x2="22" y2="10" /></>,
    lock: <><rect x="4" y="10" width="16" height="11" rx="2" /><path d="M8 10V7a4 4 0 1 1 8 0v3m-4 4v3" /></>,
    eye: <><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" /><circle cx="12" cy="12" r="3" /></>,
    eyeOff: <><path d="m3 3 18 18M10.6 10.6a2 2 0 0 0 2.8 2.8" /><path d="M9.9 5.2A10.7 10.7 0 0 1 12 5c6.5 0 10 7 10 7a15.5 15.5 0 0 1-3.1 3.9M6.2 6.2C3.5 8 2 12 2 12s3.5 7 10 7c1.1 0 2.1-.2 3-.5" /></>,
  };
  return <svg {...common}>{paths[name] ?? paths.file}</svg>;
}

function ProgressBar({ value, label }: { value: number; label: string }) {
  return <div className="progress-track" role="progressbar" aria-label={label} aria-valuenow={value} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${value}%` }} /></div>;
}

// One bell component used everywhere (header + Nudge button) so both are always the same size.
// Change BELL_SIZE to resize every bell in the app at once.
const BELL_SIZE = 22;

function BellIcon({ ringing = false, size = BELL_SIZE, className = "" }: { ringing?: boolean; size?: number; className?: string }) {
  return (
    <Image
      alt=""
      aria-hidden="true"
      className={className}
      height={size}
      src={ringing ? "/bell-active.png" : "/bell-idle.png"}
      style={{ width: size, height: size, objectFit: "contain", flexShrink: 0 }}
      unoptimized
      width={size}
    />
  );
}

function profileText(user: User | null, keys: string[], fallback: string) {
  for (const key of keys) {
    const value = user?.user_metadata[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return fallback;
}

function profileInitials(name: string) {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase() ?? "").join("") || "U";
}

function isValidAuthEmail(email: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toLocalDateTimeInputValue(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function getLocalDateTimeInputTimestamp(date: string, time: string) {
  if (!date || !time) return Number.NaN;
  return new Date(`${date}T${time}`).getTime();
}

function getNextHourDateTimeInputValue() {
  const date = new Date();
  date.setHours(date.getHours() + 1, 0, 0, 0);
  return toLocalDateTimeInputValue(date);
}

function ProfileAvatar({ name, imageUrl, className }: { name: string; imageUrl: string; className: string }) {
  const [imageFailed, setImageFailed] = useState(false);
  return (
    <span className={`avatar ${className}`}>
      {imageUrl && !imageFailed
        ? <Image alt="" className="profile-avatar-image" height={34} onError={() => setImageFailed(true)} referrerPolicy="no-referrer" src={imageUrl} unoptimized width={34} />
        : profileInitials(name)}
    </span>
  );
}

export default function Home() {
  const router = useRouter();
  const [restoredWorkspaceUiState] = useState(readWorkspaceUiState);
  const workspaceUiStateRef = useRef<WorkspaceUiState | null>(restoredWorkspaceUiState);
  const scrollRestorePendingRef = useRef(restoredWorkspaceUiState !== null);
  const messageScrollRestorePendingRef = useRef(restoredWorkspaceUiState !== null);
  const screen = useSyncExternalStore(subscribeToPageScreen, getPageScreenSnapshot, () => "landing");
  const setScreen = setPageScreen;
  const [billingCycle, setBillingCycle] = useState<BillingCycle>("monthly");
  const [displayCurrency, setDisplayCurrency] = useState<DisplayCurrency>("DZD");
  const [selectedPlan, setSelectedPlan] = useState<PlanId>("starter");
  const [trialRegistration, setTrialRegistration] = useState(false);
  const [authRole, setAuthRole] = useState<"manager" | "accountant">(() => {
    if (typeof window === "undefined") return "manager";
    const search = new URLSearchParams(window.location.search);
    return search.get("role") === "accountant" || search.has("invite") ? "accountant" : "manager";
  });
  const [authIntent, setAuthIntent] = useState<"login" | "registration">(() => {
    if (typeof window === "undefined") return "login";
    const search = new URLSearchParams(window.location.search);
    if (search.get("mode") === "login") return "login";
    return search.has("role") || search.has("invite") || search.get("payment") === "success"
      ? "registration"
      : "login";
  });
  const [pendingAccountantInvite] = useState(() =>
    typeof window === "undefined" ? "" : new URLSearchParams(window.location.search).get("invite")?.trim() ?? ""
  );
  const [restoredOtpState] = useState(readPersistedOtpState);
  useEffect(() => {
    if (authRole === "accountant") setScreen("auth");
  }, [authRole, setScreen]);
  const [authIdentifier, setAuthIdentifier] = useState(restoredOtpState?.email ?? "");
  const [otpCode, setOtpCode] = useState("");
  const [otpSent, setOtpSent] = useState(restoredOtpState?.sent ?? false);
  const [otpCooldown, setOtpCooldown] = useState(restoredOtpState?.cooldown ?? 0);
  const [otpRequestPending, setOtpRequestPending] = useState(false);
  const [authNotice, setAuthNotice] = useState("");
  const [authRestoreAttempt, setAuthRestoreAttempt] = useState(0);
  const [authBusy, setAuthBusy] = useState(false);
  const otpRequestSequenceRef = useRef(0);
  const otpVerificationInFlightRef = useRef(false);
  const restoringManagedSessionRef = useRef(false);
  const verifiedAccessTokenRef = useRef<string | null>(null);
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [workspacePlan, setWorkspacePlan] = useState<PlanId | "free">("free");
  const [workspacePlanReady, setWorkspacePlanReady] = useState(false);
  const [demoPlanPreview, setDemoPlanPreview] = useState<DemoPlanPreview | null>(null);
  const [workspacePlanExpiresAt, setWorkspacePlanExpiresAt] = useState<string | null>(null);
  const [workspacePlanIsTrial, setWorkspacePlanIsTrial] = useState(false);
  const [workspaceTrialExpired, setWorkspaceTrialExpired] = useState(false);
  const [workspaceTrialClock, setWorkspaceTrialClock] = useState<number | null>(null);
  const [awaitingPlanVerification, setAwaitingPlanVerification] = useState(false);
  const [planRefreshVersion, setPlanRefreshVersion] = useState(0);
  const authUserIdRef = useRef<string | null>(null);
  const locale = useLocale();
  const [greeting, setGreeting] = useState<Greeting>("Good morning");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [view, setView] = useState<View>(() =>
    readWorkspaceViewFromUrl(restoredWorkspaceUiState?.view ?? "Dashboard")
  );
  const [clients, setClients] = useState<Client[]>([]);
  const [currentTime, setCurrentTime] = useState<number | null>(null);
  const [clientsLoading, setClientsLoading] = useState(true);
  const [clientsLoadFailed, setClientsLoadFailed] = useState(false);
  const [documents, setDocuments] = useState<ClientDocument[]>([]);
  const [documentsLoading, setDocumentsLoading] = useState(false);
  const [documentsError, setDocumentsError] = useState("");
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [notificationsLoading, setNotificationsLoading] = useState(false);
  const [notificationError, setNotificationError] = useState("");
  const [workspaceNotifications, setWorkspaceNotifications] = useState<WorkspaceNotification[]>([]);
  const [workspaceNotificationError, setWorkspaceNotificationError] = useState("");
  const [workspaceRealtimeError, setWorkspaceRealtimeError] = useState("");
  const [teamMessageToFocus, setTeamMessageToFocus] = useState<string | null>(null);
  const [teamFileToFocus, setTeamFileToFocus] = useState<string | null>(null);
  // Live-connection problems (e.g. "socket closed: 1006") are kept separate so they
  // never hide real notifications or replace the "all caught up" empty state.
  const [realtimeError, setRealtimeError] = useState("");
  const [messages, setMessages] = useState<ClientMessage[]>([]);
  const [conversationSystemEvents, setConversationSystemEvents] = useState<ConversationSystemEvent[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [messagesError, setMessagesError] = useState("");
  const messagesChatHistoryRef = useRef<HTMLDivElement>(null);
  const pendingMessageScrollRef = useRef<{ clientId: string; messageId: string } | null>(null);
  const messagesFetchSeqRef = useRef(0);
  const pendingClientMessagesRef = useRef(new Map<string, ClientMessage>());
  const recentlySavedClientMessagesRef = useRef(new Map<string, ClientMessage>());
  const [messageSchemaNotice, setMessageSchemaNotice] = useState("");
  const [deadlineSchemaMissing, setDeadlineSchemaMissing] = useState(false);
  const [interactiveMessageSchemaAvailable, setInteractiveMessageSchemaAvailable] = useState(false);
  const [pinSystemEventsAvailable, setPinSystemEventsAvailable] = useState(false);
  const [workspaceLoadAttempt, setWorkspaceLoadAttempt] = useState(0);
  const [messageSearch, setMessageSearch] = useState(restoredWorkspaceUiState?.messageSearch ?? "");
  const [selectedMessageClientId, setSelectedMessageClientId] = useState<string | null>(
    restoredWorkspaceUiState?.selectedMessageClientId ?? null,
  );
  const requestedMessageClientIdRef = useRef<string | null>(null);
  const [messageDraft, setMessageDraft] = useState("");
  const [sendingMessage, setSendingMessage] = useState(false);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [savingMessageEdit, setSavingMessageEdit] = useState(false);
  const [editedMessageIds, setEditedMessageIds] = useState<Set<string>>(() => new Set());
  const messageComposerRef = useRef<HTMLTextAreaElement>(null);
  const [deletingMessageId, setDeletingMessageId] = useState<string | null>(null);
  const [confirmingDeleteMessageId, setConfirmingDeleteMessageId] = useState<string | null>(null);
  const [openMessageActionsId, setOpenMessageActionsId] = useState<string | null>(null);
  const [touchRevealedMessageActionsId, setTouchRevealedMessageActionsId] = useState<string | null>(null);
  const messageActionsRevealTimeoutRef = useRef<number | null>(null);
  const [messageActionsMenuPosition, setMessageActionsMenuPosition] = useState<{ top: number; left: number } | null>(null);
  const messageActionsMenuRef = useRef<HTMLDivElement>(null);
  const messageActionTriggerRefs = useRef(new Map<string, HTMLButtonElement>());
  const [messageInfoId, setMessageInfoId] = useState<string | null>(null);
  const [replyingToMessageId, setReplyingToMessageId] = useState<string | null>(null);
  const [forwardingMessageId, setForwardingMessageId] = useState<string | null>(null);
  const [forwardingToClientId, setForwardingToClientId] = useState<string | null>(null);
  const [pinningMessageId, setPinningMessageId] = useState<string | null>(null);
  const [selectedPinnedMessage, setSelectedPinnedMessage] = useState<{ clientId: string; messageId: string } | null>(null);
  const [pinReplacementMessage, setPinReplacementMessage] = useState<ClientMessage | null>(null);
  const [highlightedPinnedMessageId, setHighlightedPinnedMessageId] = useState<string | null>(null);
  const pinnedMessageHighlightTimeoutRef = useRef<number | null>(null);
  const [messagesToast, setMessagesToast] = useState("");
  useEffect(() => () => {
    if (pinnedMessageHighlightTimeoutRef.current !== null) {
      window.clearTimeout(pinnedMessageHighlightTimeoutRef.current);
    }
    if (messageActionsRevealTimeoutRef.current !== null) {
      window.clearTimeout(messageActionsRevealTimeoutRef.current);
    }
  }, []);
  useEffect(() => {
    const pendingScroll = pendingMessageScrollRef.current;
    if (
      !pendingScroll
      || selectedMessageClientId !== pendingScroll.clientId
      || !messages.some((message) => message.clientId === pendingScroll.clientId && message.id === pendingScroll.messageId)
    ) {
      return;
    }

    const history = messagesChatHistoryRef.current;
    if (!history) return;

    const animationFrame = window.requestAnimationFrame(() => {
      if (
        pendingMessageScrollRef.current?.clientId !== pendingScroll.clientId
        || pendingMessageScrollRef.current.messageId !== pendingScroll.messageId
      ) {
        return;
      }
      history.scrollTop = history.scrollHeight;
      pendingMessageScrollRef.current = null;
    });
    return () => window.cancelAnimationFrame(animationFrame);
  }, [messages, selectedMessageClientId, view]);
  const unreadCount = notifications.filter((notification) => !notification.read).length
    + workspaceNotifications.filter((notification) => !notification.is_read).length;
  const displayedNotifications: NotificationItem[] = [
    ...notifications,
    ...workspaceNotifications.map((notification) => ({
      id: `workspace-${notification.id}`,
      clientId: "",
      clientName: "Workspace",
      clientCompany: "",
      documentId: null,
      title: notification.title,
      body: notification.message,
      createdAt: notification.created_at,
      read: notification.is_read,
      workspaceNotificationId: notification.id,
      relatedMessageId: notification.related_message_id,
      relatedFileId: notification.related_file_id,
    })),
  ].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const [search, setSearch] = useState(restoredWorkspaceUiState?.search ?? "");
  const [selectedClientId, setSelectedClientId] = useState<string | null>(
    restoredWorkspaceUiState?.selectedClientId ?? null,
  );
  const [documentSearch, setDocumentSearch] = useState(restoredWorkspaceUiState?.documentSearch ?? "");
  const [documentTypes, setDocumentTypes] = useState<DocumentTypeOption[]>(defaultDocumentTypes);
  const [showAddTypeModal, setShowAddTypeModal] = useState(false);
  const [newDocumentTypeName, setNewDocumentTypeName] = useState("");
  const [newDocumentTypeDescription, setNewDocumentTypeDescription] = useState("");
  const [documentTypeFormError, setDocumentTypeFormError] = useState("");
  const [documentTypeToDelete, setDocumentTypeToDelete] = useState<DocumentTypeOption | null>(null);
  const [editingDocumentType, setEditingDocumentType] = useState<DocumentTypeOption | null>(null);
  const [documentCategory, setDocumentCategory] = useState<string>(restoredWorkspaceUiState?.documentCategory ?? "all");
  const [documentClientId, setDocumentClientId] = useState<string | null>(
    restoredWorkspaceUiState?.documentClientId ?? null,
  );
  const [selectedDocumentId, setSelectedDocumentId] = useState<string | null>(
    restoredWorkspaceUiState?.selectedDocumentId ?? null,
  );
  const [documentNotice, setDocumentNotice] = useState("");
  const [documentShareDraft, setDocumentShareDraft] = useState<DocumentShareDraft | null>(null);
  const [shareEmail, setShareEmail] = useState("");
  const [sharePhone, setSharePhone] = useState("");
  const [emailProvider, setEmailProvider] = useState<EmailProvider>("gmail");
  const [rememberEmailProvider, setRememberEmailProvider] = useState(false);
  const [shareEmailNotice, setShareEmailNotice] = useState("");
  const [sendingDocumentEmail, setSendingDocumentEmail] = useState(false);
  const [shareEmailError, setShareEmailError] = useState("");
  const [sharePhoneError, setSharePhoneError] = useState("");
  const [shareWhatsAppNotice, setShareWhatsAppNotice] = useState("");
  const [shareWhatsAppError, setShareWhatsAppError] = useState("");
  const [shareCopyError, setShareCopyError] = useState("");
  const [secureLinkCopied, setSecureLinkCopied] = useState(false);
  const copiedLinkTimerRef = useRef<number | null>(null);
  useEffect(() => {
    let savedProvider: string | null;
    try {
      savedProvider = window.localStorage.getItem(emailProviderStorageKey);
    } catch (error: unknown) {
      console.warn("Could not read the saved email provider preference:", error);
      return;
    }
    if (!isEmailProvider(savedProvider)) return;
    const frame = window.requestAnimationFrame(() => {
      setEmailProvider(savedProvider);
      setRememberEmailProvider(true);
    });
    return () => window.cancelAnimationFrame(frame);
  }, []);
  useEffect(() => () => {
    if (copiedLinkTimerRef.current !== null) window.clearTimeout(copiedLinkTimerRef.current);
  }, []);
  const [clientToDelete, setClientToDelete] = useState<Client | null>(null);
  const [deletingClient, setDeletingClient] = useState(false);
  const [showRequestForm, setShowRequestForm] = useState(false);
  const [editingClient, setEditingClient] = useState<Client | null>(null);
  const [showNotifications, setShowNotifications] = useState(false);
  const [bellAnimationVersion, setBellAnimationVersion] = useState(0);
  const previousUnreadCount = useRef(unreadCount);
  // Wraps the bell button + popover so clicks outside can close it.
  const notificationRef = useRef<HTMLDivElement>(null);
  const [newClient, setNewClient] = useState("");
  const [newCompany, setNewCompany] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newPhone, setNewPhone] = useState("");
  const [phoneCountry, setPhoneCountry] = useState<CountryCode>("DZ");
  const [countryPickerOpen, setCountryPickerOpen] = useState(false);
  const [countrySearch, setCountrySearch] = useState("");
  const countryPickerRef = useRef<HTMLDivElement>(null);
  const [newService, setNewService] = useState("");
  const [showCustomTypesPicker, setShowCustomTypesPicker] = useState(false);
  const [documentSetPickerOpen, setDocumentSetPickerOpen] = useState(false);
  const documentSetPickerRef = useRef<HTMLDivElement>(null);
  const [nudgedClients, setNudgedClients] = useState<Set<string>>(() => new Set());
  const [sendingNudgeTo, setSendingNudgeTo] = useState<string | null>(null);
  const [clientNotice, setClientNotice] = useState("");
  const [deadlineClient, setDeadlineClient] = useState<Client | null>(null);
  const [deadlineDate, setDeadlineDate] = useState("");
  const [deadlineTime, setDeadlineTime] = useState("");
  const [deadlineDraftChanged, setDeadlineDraftChanged] = useState(false);
  const [deadlineClockTime, setDeadlineClockTime] = useState(0);
  const [showDeadlineCountdown, setShowDeadlineCountdown] = useState(false);
  const [deadlineError, setDeadlineError] = useState("");
  const [savingDeadline, setSavingDeadline] = useState(false);
  const [confirmingDeadlineRemoval, setConfirmingDeadlineRemoval] = useState(false);
  const deadlineRemovalConfirmRef = useRef<HTMLButtonElement>(null);
  const [clientEditMode, setClientEditMode] = useState(false);
  const [clientFilter, setClientFilter] = useState(restoredWorkspaceUiState?.clientFilter ?? "all");
  const [showClientFilters, setShowClientFilters] = useState(false);
  const clientFiltersRef = useRef<HTMLDivElement>(null);
  const [formError, setFormError] = useState("");
  const [savingClient, setSavingClient] = useState(false);
  const [workspaceName, setWorkspaceName] = useState("");
  const [recoveryPhone, setRecoveryPhone] = useState("");
  const [settingsNotice, setSettingsNotice] = useState("");
  const [checkoutBusy, setCheckoutBusy] = useState(false);
  const [checkoutError, setCheckoutError] = useState("");
  const [paymentCategory, setPaymentCategory] = useState<"national" | "international">("national");
  const [nationalCard, setNationalCard] = useState<"edahabia" | "cib">("edahabia");
  const [internationalCard, setInternationalCard] = useState<"visa" | "mastercard" | "applepay">("visa");
  const [workspaceCode, setWorkspaceCode] = useState("");
  const [workspaceCodeLoading, setWorkspaceCodeLoading] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState("");
  const [workspaceCodeError, setWorkspaceCodeError] = useState("");
  const [publicWorkspaceId, setPublicWorkspaceId] = useState("WS-00001");
  const [showConnectClientsModal, setShowConnectClientsModal] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [managerAccessToken, setManagerAccessToken] = useState("");
  const [selectedRequestAccountantId, setSelectedRequestAccountantId] = useState("");
  const [requestClientMode, setRequestClientMode] = useState<"existing" | "new">("existing");
  const [selectedExistingClientId, setSelectedExistingClientId] = useState("");
  const [existingClientPickerOpen, setExistingClientPickerOpen] = useState(false);
  const existingClientPickerRef = useRef<HTMLDivElement>(null);
  const [accountantRequests, setAccountantRequests] = useState<AccountantRequestSummary[]>([]);
  const [expandedClientRequestIds, setExpandedClientRequestIds] = useState<Set<string>>(() => new Set());

  useLayoutEffect(() => {
    const savedScreen = readPersistedScreen() ?? (restoredWorkspaceUiState ? "app" : null);
    if (!savedScreen || savedScreen === "landing" || savedScreen === screen || screen === "restoring") {
      document.documentElement.removeAttribute("data-app-restore");
    }
  }, [restoredWorkspaceUiState, screen]);

  useEffect(() => {
    if (screen !== "app") return;
    const snapshot: WorkspaceUiState = {
      view,
      search,
      selectedClientId,
      messageSearch,
      selectedMessageClientId,
      documentSearch,
      documentCategory,
      documentClientId,
      selectedDocumentId,
      clientFilter,
      scrollY: window.scrollY,
      messageScrollTop: workspaceUiStateRef.current?.messageScrollTop ?? 0,
    };
    workspaceUiStateRef.current = snapshot;
    saveWorkspaceUiState(snapshot);
  }, [
    screen,
    view,
    search,
    selectedClientId,
    messageSearch,
    selectedMessageClientId,
    documentSearch,
    documentCategory,
    documentClientId,
    selectedDocumentId,
    clientFilter,
  ]);

  useEffect(() => {
    if (screen !== "app" || typeof window === "undefined") return;
    const url = new URL(window.location.href);
    url.pathname = "/";
    url.searchParams.set("view", workspaceViewSlugs[view]);
    window.history.replaceState(null, "", `${url.pathname}?${url.searchParams.toString()}`);
  }, [screen, view]);

  useEffect(() => {
    const saveCurrentScroll = () => {
      const snapshot = workspaceUiStateRef.current;
      if (!snapshot) return;
      saveWorkspaceUiState({
        ...snapshot,
        scrollY: window.scrollY,
        messageScrollTop: messagesChatHistoryRef.current?.scrollTop ?? snapshot.messageScrollTop,
      });
    };
    window.addEventListener("pagehide", saveCurrentScroll);
    return () => window.removeEventListener("pagehide", saveCurrentScroll);
  }, []);

  useEffect(() => {
    if (screen !== "app" || view !== "Messages") return;
    const history = messagesChatHistoryRef.current;
    if (!history) return;
    const saveMessageScroll = () => {
      const snapshot = workspaceUiStateRef.current;
      if (snapshot) workspaceUiStateRef.current = { ...snapshot, messageScrollTop: history.scrollTop };
    };
    history.addEventListener("scroll", saveMessageScroll, { passive: true });
    return () => history.removeEventListener("scroll", saveMessageScroll);
  }, [screen, view, selectedMessageClientId, messagesLoading]);

  useLayoutEffect(() => {
    if (
      !scrollRestorePendingRef.current
      || screen !== "app"
      || (view === "Clients" && clientsLoading)
      || (view === "Documents" && documentsLoading)
    ) {
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      window.scrollTo(0, restoredWorkspaceUiState?.scrollY ?? 0);
      scrollRestorePendingRef.current = false;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [screen, view, clientsLoading, documentsLoading, restoredWorkspaceUiState]);

  useLayoutEffect(() => {
    if (
      !messageScrollRestorePendingRef.current
      || screen !== "app"
      || view !== "Messages"
      || clientsLoading
      || messagesLoading
      || !selectedMessageClientId
    ) {
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      if (messagesChatHistoryRef.current) {
        messagesChatHistoryRef.current.scrollTop = restoredWorkspaceUiState?.messageScrollTop ?? 0;
      }
      messageScrollRestorePendingRef.current = false;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [screen, view, clientsLoading, messagesLoading, selectedMessageClientId, restoredWorkspaceUiState]);

  useLayoutEffect(() => {
    if (!openMessageActionsId) return;

    const updatePosition = () => {
      const trigger = messageActionTriggerRefs.current.get(openMessageActionsId);
      const menu = messageActionsMenuRef.current;
      const bubble = trigger?.closest<HTMLElement>(".message-bubble")
        ?? trigger?.closest<HTMLElement>("[data-message-action-container]");
      if (!trigger || !menu || !bubble) return;

      const bubbleRect = bubble.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const edge = 12;
      const gap = -1;
      const row = bubble.closest(".message-row");
      const isSentMessage = row?.classList.contains("sent") ?? false;
      const preferredLeft = isSentMessage
        ? bubbleRect.right - menuRect.width
        : bubbleRect.left;
      const left = Math.max(edge, Math.min(preferredLeft, window.innerWidth - menuRect.width - edge));
      const preferredTop = bubbleRect.top - menuRect.height - gap;
      const top = preferredTop >= 8
        ? preferredTop
        : Math.max(8, Math.min(bubbleRect.bottom + gap, window.innerHeight - menuRect.height - 8));

      setMessageActionsMenuPosition((current) => (
        current?.top === top && current.left === left
          ? current
          : { top, left }
      ));
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    return () => {
      window.removeEventListener("resize", updatePosition);
    };
  }, [
    clients.length,
    confirmingDeleteMessageId,
    forwardingMessageId,
    messageInfoId,
    openMessageActionsId,
  ]);

  useEffect(() => {
    const initialTimer = window.setTimeout(() => setCurrentTime(Date.now()), 0);
    const timer = window.setInterval(() => setCurrentTime(Date.now()), 60_000);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!showClientFilters) return;

    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !clientFiltersRef.current?.contains(event.target)) {
        setShowClientFilters(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setShowClientFilters(false);
    };

    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [showClientFilters]);

  useEffect(() => {
    if (otpCooldown <= 0) return;
    const timer = window.setTimeout(() => setOtpCooldown((sec) => Math.max(0, sec - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [otpCooldown]);

  useEffect(() => {
    if (otpSent) {
      savePersistedOtpState(authIdentifier, true, otpCooldown);
    } else if (!otpRequestPending) {
      clearPersistedOtpState();
    }
  }, [authIdentifier, otpCooldown, otpRequestPending, otpSent]);

  const copyWorkspaceCode = async () => {
    if (!workspaceCode) return;
    try {
      await navigator.clipboard.writeText(workspaceCode);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 2500);
    } catch (err) {
      console.error("Failed to copy code", err);
    }
  };

  useEffect(() => {
    if (!openMessageActionsId) return;

    const closeMenu = () => {
      setOpenMessageActionsId(null);
      setMessageActionsMenuPosition(null);
      setConfirmingDeleteMessageId(null);
      setMessageInfoId(null);
      setForwardingMessageId(null);
      setForwardingToClientId(null);
    };
    const handlePointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return;
      if (messageActionsMenuRef.current?.contains(event.target)) return;
      const activeTrigger = messageActionTriggerRefs.current.get(openMessageActionsId);
      if (activeTrigger?.contains(event.target)) return;
      closeMenu();
    };
    const handleScroll = (event: Event) => {
      if (event.target instanceof Node && messageActionsMenuRef.current?.contains(event.target)) return;
      closeMenu();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeMenu();
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("scroll", handleScroll, true);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("wheel", handleScroll, { capture: true, passive: true });
    window.addEventListener("touchmove", handleScroll, { capture: true, passive: true });
    window.addEventListener("resize", closeMenu);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("wheel", handleScroll, true);
      window.removeEventListener("touchmove", handleScroll, true);
      window.removeEventListener("resize", closeMenu);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [openMessageActionsId]);

  useEffect(() => {
    const updateGreeting = () => {
      const hour = new Date().getHours();
      setGreeting(hour >= 5 && hour < 12 ? "Good morning" : hour < 18 && hour >= 12 ? "Good afternoon" : "Good evening");
    };

    updateGreeting();
    const timer = window.setInterval(updateGreeting, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (unreadCount > previousUnreadCount.current) {
      setBellAnimationVersion((version) => version + 1);
    }
    previousUnreadCount.current = unreadCount;
  }, [unreadCount]);

  // Close the notifications popover on outside click or Escape.
  useEffect(() => {
    if (!showNotifications) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !notificationRef.current?.contains(event.target)) {
        setShowNotifications(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setShowNotifications(false);
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [showNotifications]);

  const handleLocaleChange = (value: string) => {
    const nextLocale = value as Locale;
    saveLocalePreference(nextLocale);
  };

  const t = useCallback((text: string) => locale === "en" ? text : translations[locale][text] ?? text, [locale]);

  // Handles redirect back from Chargily (success_url / failure_url = /?payment=success|failed).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const status = params.get("payment");
    if (!status) return;
    window.history.replaceState({}, "", window.location.pathname);
    const timer = window.setTimeout(() => {
      if (status === "success" || status === "paid") {
        setAwaitingPlanVerification(true);
        if (authUser) {
          setScreen("app");
        } else {
          setAuthNotice(t("After payment, create an account or sign in with the email you want to use. Your plan links automatically once Chargily verifies payment."));
          setScreen("auth");
        }
      } else if (status === "failed" || status === "canceled" || status === "cancelled") {
        setAwaitingPlanVerification(false);
        setCheckoutError(t("Payment failed or was cancelled. Please try again."));
        setScreen("checkout");
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [authUser, setScreen, t]);
  const localizedPhoneCountries = useMemo(() => {
    const countryNames = new Intl.DisplayNames([locale], { type: "region" });
    return phoneCountries
      .map(({ country, callingCode }) => ({
        country,
        callingCode,
        name: countryNames.of(country) ?? country,
      }))
      .sort((a, b) => a.name.localeCompare(b.name, locale));
  }, [locale]);
  const filteredPhoneCountries = useMemo(() => {
    const query = countrySearch.trim().toLocaleLowerCase(locale);
    if (!query) return localizedPhoneCountries;
    return localizedPhoneCountries.filter(({ country, callingCode, name }) =>
      name.toLocaleLowerCase(locale).includes(query)
      || country.toLocaleLowerCase(locale).includes(query)
      || callingCode.includes(query.replace(/^\+/, "")),
    );
  }, [countrySearch, locale, localizedPhoneCountries]);
  const selectedPhoneCountry = localizedPhoneCountries.find(({ country }) => country === phoneCountry)
    ?? localizedPhoneCountries.find(({ country }) => country === "DZ")!;
  const localizedView = (item: View) => t(item);
  const localizedNavItem = (item: View) => item === "Dashboard" ? t("Home") : localizedView(item);
  const profileName = profileText(authUser, ["full_name", "name", "display_name"], authUser?.email?.split("@")[0] || authUser?.phone || t("Account owner"));
  const profileContact = authUser?.email ?? authUser?.phone ?? "";
  const profileContactLabel = authUser?.email ? t("Email address") : t("Phone number");
  const profileContactType = authUser?.email ? "email" : "tel";
  const profileImage = profileText(authUser, ["avatar_url", "picture"], "");
  const profileAccountType = t("Email account");
  const authEmailValid = isValidAuthEmail(authIdentifier.trim());
  const otpCodeValid = /^\d{6}$/.test(otpCode.trim());
  const authFormValid = otpSent ? (authEmailValid && otpCodeValid) : authEmailValid;

  useEffect(() => {
    if (!countryPickerOpen) return;

    function handlePointerDown(event: MouseEvent) {
      if (event.target instanceof Node && !countryPickerRef.current?.contains(event.target)) {
        setCountryPickerOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setCountryPickerOpen(false);
    }

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [countryPickerOpen]);

  useEffect(() => {
    if (!documentSetPickerOpen) return;

    function handlePointerDown(event: MouseEvent) {
      if (event.target instanceof Node && !documentSetPickerRef.current?.contains(event.target)) {
        setDocumentSetPickerOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setDocumentSetPickerOpen(false);
    }

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [documentSetPickerOpen]);

  useEffect(() => {
    if (!existingClientPickerOpen) return;

    function handlePointerDown(event: MouseEvent) {
      if (event.target instanceof Node && !existingClientPickerRef.current?.contains(event.target)) {
        setExistingClientPickerOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setExistingClientPickerOpen(false);
    }
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [existingClientPickerOpen]);

  useEffect(() => {
    const supabase = getSupabaseClient();
    if (!supabase) return;

    let disposed = false;
    const syncAuthUser = (nextUser: User | null) => {
      const nextUserId = nextUser?.id ?? null;
      const userChanged = authUserIdRef.current !== nextUserId;
      authUserIdRef.current = nextUserId;
      if (userChanged) {
        setWorkspacePlan("free");
        setWorkspacePlanReady(false);
        setWorkspacePlanExpiresAt(null);
        setWorkspacePlanIsTrial(false);
        setWorkspaceTrialExpired(false);
        setWorkspaceNotifications([]);
        setWorkspaceNotificationError("");
        setWorkspaceRealtimeError("");
      }
      // Only enter loading state when switching to a different authenticated user;
      // otherwise authUser won't change and the workspace-fetch effect won't re-run.
      if (nextUser && userChanged) {
        setClientsLoading(true);
        setClientsLoadFailed(false);
      }
      setAuthUser((current) => current?.id === nextUserId ? current : nextUser);
    };

    let validationSequence = 0;
    const acceptSession = async (session: Session, event: string) => {
      if (otpVerificationInFlightRef.current) {
        return;
      }
      if (verifiedAccessTokenRef.current && verifiedAccessTokenRef.current === session.access_token) {
        verifiedAccessTokenRef.current = null;
        return;
      }
      if (readPersistedOtpState()?.sent) {
        setScreen("auth");
        setClientsLoading(false);
        return;
      }
      const currentValidation = ++validationSequence;
      try {
        const accessResponse = await fetch("/api/auth/manager-access", {
          cache: "no-store",
          headers: { Authorization: `Bearer ${session.access_token}` },
        });
        if (disposed || currentValidation !== validationSequence) return;
        if (accessResponse.status === 401 || accessResponse.status === 403) {
          const pendingOtpState = readPersistedOtpState();
          if (pendingOtpState?.sent) {
            setScreen("auth");
            setClientsLoading(false);
            setAuthNotice(t("The session is still reconnecting. Enter the newest code sent to your email."));
            return;
          }
          await supabase.auth.signOut({ scope: "local" });
          syncAuthUser(null);
          setOtpSent(false);
          setOtpCode("");
          setOtpCooldown(0);
          clearPersistedOtpState();
          setAuthNotice("");
          setScreen("auth");
          setClientsLoading(false);
          return;
        }
        if (!accessResponse.ok) {
          if (authUserIdRef.current !== null) {
            setClientsLoading(false);
            return;
          }
          setAuthNotice(t("Could not verify manager access. Please try again."));
          setScreen("auth");
          setClientsLoading(false);
          return;
        }

        const accessResult = await accessResponse.json() as {
          role?: unknown;
          workspaces?: Array<{ managerId?: unknown; role?: unknown }>;
        };
        const workspaces = Array.isArray(accessResult.workspaces) ? accessResult.workspaces : [];
        const hasManagerWorkspace = workspaces.some((workspace) => workspace.role === "manager");
        const invite = pendingAccountantInvite
          || new URLSearchParams(window.location.search).get("invite")
          || "";
        const inviteQuery = invite ? `&invite=${encodeURIComponent(invite)}` : "";
        if (authRole === "accountant" || (accessResult.role === "accountant" && !hasManagerWorkspace)) {
          const hasAccountantWorkspace = workspaces.some((workspace) => workspace.role === "accountant");
          const requireJoin = !invite && !hasAccountantWorkspace;
          if (requireJoin) clearStoredAccountantWorkspace();
          const accountantPath = getAccountantPostAuthPath(workspaces, invite, requireJoin);
          if (accountantPath.startsWith("/accountant?join=1")) {
            window.sessionStorage.setItem(accountantAuthHandoffKey, "1");
          } else {
            window.sessionStorage.removeItem(accountantAuthHandoffKey);
          }
          window.location.assign(accountantPath);
          return;
        }
        if (accessResult.role === "manager" && invite) {
          router.replace("/");
          return;
        }
        if (workspaces.length > 1 && !hasManagerWorkspace) {
          router.replace(`/accountant?switcher=1${inviteQuery}`);
          return;
        }
        if (accessResult.role !== "manager" && accessResult.role !== "platform_admin") {
          await supabase.auth.signOut({ scope: "local" });
          syncAuthUser(null);
          setAuthNotice("");
          setScreen("auth");
          setClientsLoading(false);
          return;
        }

        syncAuthUser(session.user);
        if (event === "SIGNED_IN" || event === "INITIAL_SESSION") {
          setOtpSent(false);
          setOtpCode("");
          setOtpCooldown(0);
          const savedScreen = readPersistedScreen();
          if (event === "SIGNED_IN" || !savedScreen || savedScreen === "app") {
            setScreen("app");
          }
        }
      } catch (error: unknown) {
        if (!disposed && currentValidation === validationSequence) {
          if (authUserIdRef.current !== null) {
            console.warn("Manager access check skipped after transient error:", error);
            setClientsLoading(false);
            return;
          }
          setAuthNotice(error instanceof Error ? error.message : t("Could not verify manager access. Please try again."));
          setScreen("auth");
          setClientsLoading(false);
        }
      }
    };

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (otpVerificationInFlightRef.current) {
        return;
      }
      setManagerAccessToken(session?.access_token ?? "");
      if (!session && readPersistedOtpState()?.sent) {
        setScreen("auth");
        return;
      }
      if (session && event === "SIGNED_IN") {
        if (restoringManagedSessionRef.current) return;
        void acceptSession(session, event);
        return;
      }
      if (session && event !== "SIGNED_OUT") {
        if (event !== "TOKEN_REFRESHED" && event !== "USER_UPDATED" && event !== "PASSWORD_RECOVERY" && event !== "MFA_CHALLENGE_VERIFIED") {
          return;
        }
      }
      syncAuthUser(session?.user ?? null);
      if (!session) {
        validationSequence += 1;
        setClients([]);
        setClientsLoadFailed(false);
        if (event !== "INITIAL_SESSION") setClientsLoading(false);
        setDocuments([]);
        setDocumentsLoading(false);
        setDocumentsError("");
        setNotifications([]);
        setNotificationsLoading(false);
        setNotificationError("");
        setWorkspaceNotifications([]);
        setWorkspaceNotificationError("");
        setWorkspaceRealtimeError("");
        setTeamMessageToFocus(null);
        setTeamFileToFocus(null);
        setRealtimeError("");
        setMessages([]);
        setConversationSystemEvents([]);
        setMessagesLoading(false);
        setMessagesError("");
        setMessageSchemaNotice("");
        setInteractiveMessageSchemaAvailable(false);
        setPinSystemEventsAvailable(false);
        setSelectedMessageClientId(null);
        setDocumentTypes(defaultDocumentTypes);
        setDocumentCategory("all");
        setShowAddTypeModal(false);
        setNewDocumentTypeName("");
        setNewDocumentTypeDescription("");
        setDocumentTypeFormError("");
        setDocumentTypeToDelete(null);
        setClientNotice("");
        setWorkspaceCode("");
        setQrDataUrl("");
        setPublicWorkspaceId("WS-00001");
        setShowConnectClientsModal(false);
        setOtpSent(false);
        setOtpCode("");
        setOtpCooldown(0);
        if (event === "SIGNED_OUT") {
          clearWorkspaceUiState();
          workspaceUiStateRef.current = null;
          scrollRestorePendingRef.current = false;
          messageScrollRestorePendingRef.current = false;
          setView("Dashboard");
          setSelectedMessageClientId(null);
          setSelectedClientId(null);
          setDocumentClientId(null);
          setSelectedDocumentId(null);
          setScreen("landing");
        }
        return;
      }
      setAuthNotice("");
    });

    let retryRestoreTimer: number | undefined;
    restoringManagedSessionRef.current = true;
    void restoreServerManagedSession(supabase).then(async ({ authenticated }) => {
      if (disposed) return;
      if (otpVerificationInFlightRef.current || authUserIdRef.current !== null) return;
      if (readPersistedOtpState()?.sent) {
        setScreen("auth");
        setClientsLoading(false);
        return;
      }
      const restoreSearch = new URLSearchParams(window.location.search);
      if (restoreSearch.get("role") === "accountant" || restoreSearch.has("invite")) {
        setScreen("auth");
      }
      if (!authenticated) {
        syncAuthUser(null);
        setClientsLoading(false);
        setClientsLoadFailed(false);
        const savedScreen = readPersistedScreen();
        if (restoreSearch.get("role") === "accountant" || restoreSearch.has("invite") || readPersistedOtpState()?.sent) {
          setScreen("auth");
          return;
        }
        if (savedScreen === "app") {
          setAuthNotice("");
          setScreen("auth");
          return;
        }
        if (!savedScreen) setScreen("landing");
        return;
      }

      const { data, error } = await supabase.auth.getSession();
      if (error) {
        setClientsLoading(false);
        if (readPersistedScreen() === "app") {
          retryRestoreTimer = window.setTimeout(() => {
            if (!disposed) setAuthRestoreAttempt((attempt) => attempt + 1);
          }, 3_000);
        }
        return;
      }
      if (data.session) {
        await acceptSession(data.session, "INITIAL_SESSION");
      } else {
        syncAuthUser(null);
        setClientsLoading(false);
        setClientsLoadFailed(false);
        const savedScreen = readPersistedScreen();
        if (savedScreen === "app") {
          setAuthNotice("");
          setScreen("auth");
        } else if (!savedScreen) {
          setScreen("landing");
        }
      }
    }).catch(() => {
      if (!disposed) {
        setClientsLoading(false);
        if (readPersistedScreen() === "app") {
          retryRestoreTimer = window.setTimeout(() => {
            if (!disposed) setAuthRestoreAttempt((attempt) => attempt + 1);
          }, 3_000);
        }
      }
    }).finally(() => {
      restoringManagedSessionRef.current = false;
    });

    return () => {
      disposed = true;
      if (retryRestoreTimer) window.clearTimeout(retryRestoreTimer);
      subscription.unsubscribe();
    };
  }, [t, authRestoreAttempt, authRole, pendingAccountantInvite, router, setScreen]);

  useEffect(() => {
    const userId = authUser?.id;
    const supabase = getSupabaseClient();
    if (!userId || !supabase) return;
    if (workspacePlan !== "pro") return;

    let active = true;
    const loadWorkspaceNotifications = async () => {
      try {
        const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
        if (sessionError) throw sessionError;
        if (!sessionData.session) return;
        const response = await fetch("/api/team/notifications", {
          cache: "no-store",
          headers: { Authorization: `Bearer ${sessionData.session.access_token}` },
        });
        const result = await response.json() as { data?: WorkspaceNotification[]; error?: string };
        if (!response.ok) throw new Error(result.error || "Could not load workspace notifications.");
        if (active) {
          setWorkspaceNotifications(result.data ?? []);
          setWorkspaceNotificationError("");
        }
      } catch (error: unknown) {
        if (active) {
          setWorkspaceNotificationError(error instanceof Error ? error.message : "Could not load workspace notifications.");
        }
      }
    };

    void loadWorkspaceNotifications();
    let channel: ReturnType<typeof supabase.channel> | null = null;
    const subscribe = async () => {
      try {
        const { data: sessionData, error } = await supabase.auth.getSession();
        if (error) throw error;
        if (!sessionData.session || !active) return;
        await supabase.realtime.setAuth(sessionData.session.access_token);
        channel = supabase
          .channel(`workspace-notifications-${userId}`)
          .on("postgres_changes", {
            event: "*",
            schema: "public",
            table: "workspace_notifications",
            filter: `recipient_id=eq.${userId}`,
          }, () => {
            void loadWorkspaceNotifications();
          })
          .subscribe((status) => {
            if (!active) return;
            if (status === "CHANNEL_ERROR") {
              setWorkspaceRealtimeError("Workspace notifications are not updating in real time. Refresh the page to retry.");
            } else if (status === "SUBSCRIBED") {
              setWorkspaceRealtimeError("");
            }
          });
      } catch (error: unknown) {
        if (active) {
          setWorkspaceNotificationError(error instanceof Error ? error.message : "Could not connect to workspace notifications.");
        }
      }
    };
    void subscribe();

    return () => {
      active = false;
      if (channel) void supabase.removeChannel(channel);
    };
  }, [authUser?.id, workspacePlan]);

  useEffect(() => {
    const userId = authUser?.id;
    if (!userId) return;

    const supabase = getSupabaseClient();
    if (!supabase) return;

    let active = true;
    let refreshTimer: number | undefined;
    let refreshing = false;

    const restoreAndSchedule = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        const { data: currentData, error: currentError } = await supabase.auth.getSession();
        if (currentError) throw currentError;
        let session = currentData.session;
        if (
          !session
          || typeof session.expires_at !== "number"
          || session.expires_at * 1000 <= Date.now() + 5 * 60 * 1000
        ) {
          restoringManagedSessionRef.current = true;
          let restored: Awaited<ReturnType<typeof restoreServerManagedSession>>;
          try {
            restored = await restoreServerManagedSession(supabase);
          } finally {
            restoringManagedSessionRef.current = false;
          }
          if (!active) return;
          if (!restored.authenticated) {
            await supabase.auth.signOut({ scope: "local" });
            setAuthNotice("");
            setScreen("auth");
            return;
          }

          const refreshedSession = await supabase.auth.getSession();
          if (refreshedSession.error) throw refreshedSession.error;
          session = refreshedSession.data.session;
        }
        if (!active) return;
        if (!session) throw new Error(t("Could not restore your sign-in session."));

        const expiresAt = session.expires_at;
        const refreshAfter = typeof expiresAt === "number"
          ? Math.max(30_000, expiresAt * 1000 - Date.now() - 5 * 60 * 1000)
          : 45 * 60 * 1000;
        refreshTimer = window.setTimeout(() => void restoreAndSchedule(), refreshAfter);
      } catch {
        if (active) refreshTimer = window.setTimeout(() => void restoreAndSchedule(), 15_000);
      } finally {
        refreshing = false;
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        if (refreshTimer) window.clearTimeout(refreshTimer);
        void restoreAndSchedule();
      }
    };

    void restoreAndSchedule();
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      active = false;
      if (refreshTimer) window.clearTimeout(refreshTimer);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [authUser?.id, setScreen, t]);

  useEffect(() => {
    const userId = authUser?.id;
    if (!userId) return;

    const supabase = getSupabaseClient();
    if (!supabase) return;

    let active = true;
    let checking = false;
    const verifyManagerAccess = async () => {
      if (checking) return;
      checking = true;
      try {
        const accessToken = await getServerManagedAccessToken(supabase);
        if (!accessToken) {
          await supabase.auth.signOut({ scope: "local" });
          if (!active) return;
          setAuthNotice("");
          setScreen("auth");
          return;
        }

        const response = await fetch("/api/auth/manager-access", {
          cache: "no-store",
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(30_000),
        });
        if (!active) return;
        if (response.status === 401 || response.status === 403) {
          await supabase.auth.signOut({ scope: "local" });
          if (!active) return;
          setAuthNotice("");
          setScreen("auth");
          return;
        }

        if (!response.ok) {
          return;
        }

        const accessResult = await response.json() as { role?: unknown };
        if (accessResult.role !== "manager" && accessResult.role !== "platform_admin") {
          await supabase.auth.signOut({ scope: "local" });
          if (!active) return;
          setAuthNotice("");
          setScreen("auth");
        }
      } catch (error: unknown) {
        if (active) {
          console.warn("Manager access verification skipped after transient error:", error);
        }
      } finally {
        checking = false;
      }
    };

    const timer = window.setInterval(() => void verifyManagerAccess(), 60_000);
    window.addEventListener("focus", verifyManagerAccess);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", verifyManagerAccess);
    };
  }, [authUser?.id, setScreen, t]);

  useEffect(() => {
    let disposed = false;
    let attempts = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;

    function scheduleExpiryRefresh(expiresAt: unknown) {
      if (typeof expiresAt !== "string") return;
      const expiry = Date.parse(expiresAt);
      if (!Number.isFinite(expiry)) return;
      const delay = Math.max(1000, expiry - Date.now() + 100);
      expiryTimer = setTimeout(() => {
        if (!disposed) void loadPlan();
      }, delay);
    }

    function retryPlanVerification() {
      if (attempts < 12) {
        attempts += 1;
        retryTimer = setTimeout(() => void loadPlan(), 5000);
        return;
      }

      console.error("Could not verify the paid-plan claim after 12 attempts.");
    }

    async function loadPlan() {
      if (!authUser) return;

      try {
        const supabase = getSupabaseClient();
        if (!supabase) throw new Error("Supabase is not configured.");

        let tokenTimeout: number | null = null;
        const accessToken = await Promise.race([
          getServerManagedAccessToken(supabase),
          new Promise<never>((_, reject) => {
            tokenTimeout = window.setTimeout(
              () => reject(new Error("Timed out while restoring the workspace session.")),
              15_000,
            );
          }),
        ]).finally(() => {
          if (tokenTimeout !== null) window.clearTimeout(tokenTimeout);
        });
        if (disposed) return;
        if (!accessToken) throw new Error("No authenticated workspace session is available.");

        if (awaitingPlanVerification) {
          let claimResponse: Response;
          try {
            claimResponse = await fetch("/api/subscription/claim", {
              method: "POST",
              headers: { Authorization: `Bearer ${accessToken}` },
              signal: AbortSignal.timeout(15_000),
            });
          } catch (error: unknown) {
            console.warn("Could not reach the paid-plan claim endpoint:", error);
            retryPlanVerification();
            return;
          }
          const claimData: { plan?: unknown; expiresAt?: unknown; isTrial?: unknown; error?: unknown } | null =
            await claimResponse.json().catch(() => null);
          if (disposed) return;

          if (claimResponse.status === 202) {
            retryPlanVerification();
            return;
          }

          if (claimResponse.ok && (claimData?.plan === "starter" || claimData?.plan === "pro")) {
            if (claimData.plan !== "pro") {
              setWorkspaceNotifications([]);
              setWorkspaceNotificationError("");
              setWorkspaceRealtimeError("");
            }
            setWorkspacePlan(claimData.plan);
            setWorkspacePlanReady(true);
            setWorkspacePlanExpiresAt(typeof claimData.expiresAt === "string" ? claimData.expiresAt : null);
            setWorkspacePlanIsTrial(claimData.isTrial === true);
            setWorkspaceTrialExpired(false);
            scheduleExpiryRefresh(claimData.expiresAt);
            setAwaitingPlanVerification(false);
            return;
          }

          if (claimResponse.status !== 404) {
            console.warn("Could not link the paid checkout to this account:", claimData?.error ?? claimResponse.status);
            return;
          }
        }

        const planResponse = await fetch("/api/subscription/plan", {
          cache: "no-store",
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(15_000),
        });
        const planData: {
          plan?: unknown;
          expiresAt?: unknown;
          isTrial?: unknown;
          trialExpired?: unknown;
          error?: unknown;
        } | null = await planResponse.json().catch(() => null);
        if (disposed) return;

        if (!planResponse.ok) {
          throw new Error(typeof planData?.error === "string"
            ? planData.error
            : `Plan request failed with status ${planResponse.status}.`);
        }
        if (planData?.plan !== "free" && planData?.plan !== "starter" && planData?.plan !== "pro") {
          throw new Error("The subscription response did not contain a valid plan.");
        }

        if (planData.plan === "starter" || planData.plan === "pro") {
          if (planData.plan !== "pro") {
            setWorkspaceNotifications([]);
            setWorkspaceNotificationError("");
            setWorkspaceRealtimeError("");
          }
          setWorkspacePlan(planData.plan);
          setWorkspacePlanReady(true);
          setWorkspacePlanExpiresAt(typeof planData.expiresAt === "string" ? planData.expiresAt : null);
          setWorkspacePlanIsTrial(planData.isTrial === true);
          setWorkspaceTrialExpired(false);
          scheduleExpiryRefresh(planData.expiresAt);
          setAwaitingPlanVerification(false);
          return;
        }

        if (awaitingPlanVerification) {
          retryPlanVerification();
          return;
        }

        setWorkspacePlan("free");
        setWorkspacePlanReady(true);
        setWorkspacePlanExpiresAt(null);
        setWorkspacePlanIsTrial(false);
        setWorkspaceTrialExpired(planData.trialExpired === true);
        setWorkspaceNotifications([]);
        setWorkspaceNotificationError("");
        setWorkspaceRealtimeError("");
        setAwaitingPlanVerification(false);
      } catch (error: unknown) {
        if (disposed) return;
        console.error("Could not verify the authenticated workspace subscription:", error);
      }
    }

    void loadPlan();
    const refreshPlanOnReturn = () => {
      if (document.visibilityState === "visible") setPlanRefreshVersion((version) => version + 1);
    };
    window.addEventListener("focus", refreshPlanOnReturn);
    window.addEventListener("pageshow", refreshPlanOnReturn);
    document.addEventListener("visibilitychange", refreshPlanOnReturn);
    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (expiryTimer) clearTimeout(expiryTimer);
      window.removeEventListener("focus", refreshPlanOnReturn);
      window.removeEventListener("pageshow", refreshPlanOnReturn);
      document.removeEventListener("visibilitychange", refreshPlanOnReturn);
    };
  }, [authUser, awaitingPlanVerification, planRefreshVersion]);

  useEffect(() => {
    const expiresAt = demoPlanPreview?.expiresAt
      ?? (workspacePlanIsTrial ? workspacePlanExpiresAt : null);
    if (!expiresAt) return;
    const updateTrialClock = () => setWorkspaceTrialClock(Date.now());
    updateTrialClock();
    const timer = window.setInterval(updateTrialClock, 60_000);
    return () => window.clearInterval(timer);
  }, [demoPlanPreview?.expiresAt, workspacePlanExpiresAt, workspacePlanIsTrial]);

  useEffect(() => {
    if (!demoPlanPreview?.expiresAt) return;
    const expiresAt = Date.parse(demoPlanPreview.expiresAt);
    if (!Number.isFinite(expiresAt)) return;
    const timer = window.setTimeout(() => {
      setDemoPlanPreview((current) =>
        current?.expiresAt === demoPlanPreview.expiresAt ? null : current
      );
    }, Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [demoPlanPreview?.expiresAt]);

  useEffect(() => {
    if (!authUser) return;
    const activeUser = authUser;
    const supabase = getSupabaseClient();
    if (!supabase) return;
    const activeSupabase = supabase;

    let disposed = false;
    let channel: ReturnType<typeof activeSupabase.channel> | null = null;
    requestedMessageClientIdRef.current = new URLSearchParams(window.location.search).get("clientId");
    async function loadWorkspaceRecords() {
      const localDocumentTypes = readDocumentTypes(activeUser.id);
      setDocumentTypes(localDocumentTypes);
      const accessToken = await getServerManagedAccessToken(activeSupabase);
      if (disposed) return;
      if (accessToken) {
        setManagerAccessToken(accessToken);
        void fetch("/api/team/accountant-requests", {
          cache: "no-store",
          headers: { Authorization: `Bearer ${accessToken}` },
        })
          .then(async (res) => {
            if (!res.ok) return;
            const json = await res.json() as {
              data?: {
                requests?: AccountantRequestSummary[];
              };
            };
            if (!disposed && Array.isArray(json.data?.requests)) {
              setAccountantRequests(json.data.requests);
            }
          })
          .catch(() => {});
        void (async () => {
          try {
            const headers = { Authorization: `Bearer ${accessToken}` };
            const response = await fetch("/api/workspace/document-types", { cache: "no-store", headers });
            const result = await response.json() as {
              data?: unknown;
              legacyImported?: boolean;
              error?: string;
            };
            if (!response.ok || !Array.isArray(result.data)) {
              throw new Error(result.error || "Could not load workspace document types.");
            }

            let sharedTypes = parseDocumentTypeOptions(result.data);
            if (!sharedTypes) throw new Error("The shared document type list is invalid.");
            if (result.legacyImported === false) {
              const importTypes = hasStoredDocumentTypes(activeUser.id)
                ? localDocumentTypes
                : defaultDocumentTypes;
              const importResponse = await fetch("/api/workspace/document-types", {
                method: "POST",
                headers: { ...headers, "Content-Type": "application/json" },
                body: JSON.stringify({ types: importTypes, replace: true, legacyImport: true }),
              });
              const imported = await importResponse.json() as { data?: unknown; error?: string };
              if (!importResponse.ok || !Array.isArray(imported.data)) {
                throw new Error(imported.error || "Could not migrate document types to the shared workspace catalog.");
              }
              sharedTypes = parseDocumentTypeOptions(imported.data);
              if (!sharedTypes) throw new Error("The shared document type list is invalid.");
            }
            if (disposed) return;
            setDocumentTypes(sharedTypes);
            try {
              window.localStorage.setItem(`autolyn-document-types-${activeUser.id}`, JSON.stringify(sharedTypes));
            } catch (storageError: unknown) {
              console.warn("Could not cache shared workspace document types:", storageError);
            }
          } catch (typeError: unknown) {
            if (!disposed) {
              setDocumentNotice(typeError instanceof Error
                ? `Could not load shared document types. ${typeError.message}`
                : "Could not load shared document types.");
            }
          }
        })();
      }
      const messagesRequest = (async (): Promise<{
        messageRows: unknown[];
        systemEventRows: unknown[];
        messageError: string;
        supportsInteractiveActions: boolean;
        supportsSystemEvents: boolean;
      }> => {
        try {
          if (!accessToken) throw new Error(t("Sign in again to load your clients."));
          const response = await fetch("/api/messages", {
            headers: { Authorization: `Bearer ${accessToken}` },
            cache: "no-store",
            signal: AbortSignal.timeout(messageRequestTimeoutMs),
          });
          const result = await response.json() as {
            data?: unknown;
            events?: unknown;
            error?: unknown;
            interactiveActionsAvailable?: unknown;
            systemEventsAvailable?: unknown;
          };
          if (!response.ok || !Array.isArray(result.data)) {
            throw new Error(getApiErrorMessage(result) ?? `Message history request failed (HTTP ${response.status}).`);
          }
          return {
            messageRows: result.data,
            systemEventRows: Array.isArray(result.events) ? result.events : [],
            messageError: "",
            supportsInteractiveActions: result.interactiveActionsAvailable !== false,
            supportsSystemEvents: result.systemEventsAvailable === true,
          };
        } catch (error: unknown) {
          return {
            messageRows: [],
            systemEventRows: [],
            messageError: error instanceof Error ? error.message : "Unexpected error.",
            supportsInteractiveActions: false,
            supportsSystemEvents: false,
          };
        }
      })();
      let clientRows: StoredClientRow[] = [];
      let clientsLoadError = "";
      let deadlineMigrationMissing = false;
      if (!accessToken) {
        clientsLoadError = t("Sign in again to load your clients.");
      }
      if (!clientsLoadError) {
        const response = await fetch("/api/clients", {
          headers: { Authorization: `Bearer ${accessToken}` },
          cache: "no-store",
          signal: AbortSignal.timeout(30_000),
        });
        const result = await response.json() as {
          data?: unknown;
          error?: unknown;
          deadlineSchemaMissing?: unknown;
        };
        if (!response.ok || !Array.isArray(result.data)) {
          clientsLoadError = getApiErrorMessage(result)
            ?? `Client list request failed (HTTP ${response.status}).`;
        } else if (!result.data.every(isStoredClientRow)) {
          clientsLoadError = t("The database returned invalid client records.");
        } else {
          clientRows = result.data;
          deadlineMigrationMissing = result.deadlineSchemaMissing === true;
        }
      }
      if (disposed) return;
      if (clientsLoadError) {
        setDeadlineSchemaMissing(false);
        setClientsLoading(false);
        setClientsLoadFailed(true);
        setClientNotice(`${t("Could not load client records.")} ${clientsLoadError}`);
        setNotificationError(`${t("Could not load notifications because client records failed to load.")} ${clientsLoadError}`);
        setNotificationsLoading(false);
        setMessagesError(`${t("Could not load messages because client records failed to load.")} ${clientsLoadError}`);
        setMessagesLoading(false);
        return;
      }

      const loadedClients: Client[] = clientRows.map((client, index) => ({
        id: String(client.id),
        name: client.name,
        company: client.company_name,
        email: client.email,
        phone: client.phone,
        documentSet: client.document_set,
        requests: client.requests,
        deadlineAt: client.deadline_at,
        deadlineNotificationStatus: client.deadline_notification_status,
        deadlineNotificationError: client.deadline_notification_last_error,
        color: ["teal", "blue", "violet", "amber"][index % 4],
      }));
      setClients(loadedClients);
      setClientsLoadFailed(false);
      setDeadlineSchemaMissing(deadlineMigrationMissing);
      setSelectedMessageClientId((current) => {
        const requestedClient = loadedClients.find((client) => client.id === requestedMessageClientIdRef.current);
        if (requestedClient?.id) return requestedClient.id;
        return current && loadedClients.some((client) => client.id === current)
          ? current
          : loadedClients[0]?.id ?? null;
      });
      setClientsLoading(false);
      setClientNotice(deadlineMigrationMissing
        ? t("Clients are available; deadlines require Supabase migration 20261208000000_client_submission_deadlines.sql.")
        : "");
      const clientsById = new Map(loadedClients.flatMap((client) => client.id ? [[client.id, client] as const] : []));
      const clientIds = loadedClients.flatMap((client) => client.id ? [client.id] : []);
      if (clientIds.length === 0) {
        setSelectedMessageClientId(null);
        setNotifications([]);
        setMessages([]);
        setConversationSystemEvents([]);
        setDocumentsLoading(true);
        setNotificationsLoading(false);
        setMessagesLoading(false);
        setMessageSchemaNotice("");
        setInteractiveMessageSchemaAvailable(false);
        setPinSystemEventsAvailable(false);
        try {
          const accountantDocuments = await fetchManagerAccountantDocuments(activeSupabase);
          if (disposed) return;
          setDocuments(accountantDocuments);
          setDocumentsError("");
        } catch (error: unknown) {
          if (disposed) return;
          setDocuments([]);
          setDocumentsError(`Could not load accountant submissions. ${error instanceof Error ? error.message : "Unexpected error."}`);
        } finally {
          if (!disposed) setDocumentsLoading(false);
        }
        const emptyClientsChannel = activeSupabase
          .channel(`manager-accountant-sync-${activeUser.id}`)
          .on("postgres_changes", {
            event: "*",
            schema: "public",
            table: "clients",
            filter: `manager_id=eq.${activeUser.id}`,
          }, () => {
            void loadWorkspaceRecords();
          })
          .on("postgres_changes", {
            event: "*",
            schema: "public",
            table: "accountant_private_documents",
            filter: `manager_id=eq.${activeUser.id}`,
          }, () => {
            void loadWorkspaceRecords();
          })
          .subscribe();
        channel = emptyClientsChannel;
        return;
      }

      let readIds = new Set<string>();
      try {
        readIds = readNotificationIds(activeUser.id);
      } catch (error: unknown) {
        setNotificationError(error instanceof Error ? error.message : "Could not load saved notification read state.");
      }

      const accountantDocumentsLoad = (async () => {
        try {
          return { documents: await fetchManagerAccountantDocuments(activeSupabase), error: "" };
        } catch (error: unknown) {
          return {
            documents: [] as ClientDocument[],
            error: error instanceof Error ? error.message : "Unexpected error.",
          };
        }
      })();

      const documentsLoad = activeSupabase
        .from("client_documents")
        .select("id, client_id, uploaded_by, storage_path, file_name, mime_type, size_bytes, category, created_at")
        .in("client_id", clientIds)
        .order("created_at", { ascending: false })
        .abortSignal(AbortSignal.timeout(30_000))
        .then(async ({ data: initialDocumentRows, error: initialDocumentError }) => {
          if (disposed) return;
          // Explicitly typed so the fallback query (which has no `category` column) is assignable.
          let documentRows: StoredClientDocument[] | null = initialDocumentRows;
          let documentError = initialDocumentError;
          if (documentError && isMissingClientDocumentCategory(documentError)) {
            const fallback = await activeSupabase
              .from("client_documents")
              .select("id, client_id, uploaded_by, storage_path, file_name, mime_type, size_bytes, created_at")
              .in("client_id", clientIds)
              .order("created_at", { ascending: false })
              .abortSignal(AbortSignal.timeout(30_000));
            documentRows = fallback.data;
            documentError = fallback.error;
          }
          if (disposed) return;
          const { documents: accountantDocuments, error: accountantDocumentsError } = await accountantDocumentsLoad;
          if (disposed) return;
          if (documentError) {
            setDocumentsError(`Could not load documents. ${documentError.message}${accountantDocumentsError ? ` Could not load accountant submissions. ${accountantDocumentsError}` : ""}`);
            setDocuments(accountantDocuments);
          } else {
            const clientDocuments = (documentRows ?? []).map((document): ClientDocument & { clientId: string } => ({
              id: document.id,
              clientId: String(document.client_id),
              uploadedBy: document.uploaded_by,
              storagePath: document.storage_path,
              fileName: document.file_name,
              mimeType: document.mime_type,
              sizeBytes: Number(document.size_bytes),
              category: typeof document.category === "string" ? documentCategoryFromDatabase(document.category) : "other",
              createdAt: document.created_at,
              source: "client",
            }));
            const fetched = [...clientDocuments, ...accountantDocuments]
              .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));

            setDocuments(fetched);
            const clientUploads = clientDocuments.filter((doc) => doc.uploadedBy !== activeUser.id);
            const notifs: NotificationItem[] = clientUploads.map((doc) => {
              const client = clientsById.get(doc.clientId);
              return {
                id: `doc-${doc.id}`,
                clientId: doc.clientId,
                documentId: doc.id,
                clientName: client?.name ?? "Client",
                clientCompany: client?.company ?? "",
                title: "New document received",
                body: `${client?.name ?? "Client"} uploaded ${doc.fileName}`,
                createdAt: doc.createdAt,
                read: readIds.has(`doc-${doc.id}`),
              };
            });
            setNotifications(notifs);
            setDocumentsError(accountantDocumentsError
              ? `Could not load accountant submissions. ${accountantDocumentsError}`
              : "");
          }
          setDocumentsLoading(false);
          setNotificationsLoading(false);
        });

      let supportsSystemEvents = false;
      const messagesLoad = (async () => {
        const {
          messageRows,
          systemEventRows,
          messageError,
          supportsInteractiveActions,
          supportsSystemEvents: systemEventsAvailable,
        } = await messagesRequest;
        supportsSystemEvents = systemEventsAvailable;

        if (disposed) return;
        setInteractiveMessageSchemaAvailable(supportsInteractiveActions);
        setPinSystemEventsAvailable(supportsSystemEvents);
        if (messageError) {
          setMessagesError(`Could not load messages. ${messageError}`);
          setMessages([]);
          setConversationSystemEvents([]);
        } else {
          const schemaNotices = [
            !supportsInteractiveActions
              ? "Reply, forward, and pin require the latest Supabase Messages migration."
              : "",
            !supportsSystemEvents
              ? "Persistent pin notifications require Supabase migration 20261212000000_pinned_message_system_events.sql."
              : "",
          ].filter(Boolean);
          setMessageSchemaNotice(schemaNotices.map((notice) => t(notice)).join(" "));
          setMessages(messageRows.filter(isStoredClientMessage).map(messageFromRecord));
          setConversationSystemEvents(systemEventRows
            .filter(isStoredConversationSystemEvent)
            .map(systemEventFromRecord));
          setMessagesError("");
        }
        setMessagesLoading(false);
      })();

      const notificationsLoad = Promise.resolve().then(() => {
        if (disposed) return;
        setNotificationsLoading(false);
      });

      await Promise.all([documentsLoad, messagesLoad, notificationsLoad]);
      if (disposed) return;

      const realtimeChannel = activeSupabase
        .channel(`manager-notifications-${activeUser.id}`)
        .on("postgres_changes", {
          event: "*",
          schema: "public",
          table: "clients",
          filter: `manager_id=eq.${activeUser.id}`,
        }, () => {
          void loadWorkspaceRecords();
        })
        .on("postgres_changes", {
          event: "*",
          schema: "public",
          table: "client_documents",
        }, (payload) => {
          if (payload.eventType === "DELETE") {
            if (typeof payload.old.id === "string") {
              setDocuments((current) => current.filter((document) => document.id !== payload.old.id));
            }
            return;
          }
          const record = payload.new;
          if (
            typeof record.id !== "string"
            || (typeof record.client_id !== "string" && typeof record.client_id !== "number")
            || typeof record.uploaded_by !== "string"
            || typeof record.storage_path !== "string"
            || typeof record.file_name !== "string"
            || typeof record.mime_type !== "string"
            || typeof record.size_bytes !== "number"
            || typeof record.category !== "string"
            || typeof record.created_at !== "string"
            || !clientsById.has(String(record.client_id))
          ) return;
          setDocuments((current) => [{
            id: record.id as string,
            clientId: String(record.client_id),
            uploadedBy: record.uploaded_by as string,
            storagePath: record.storage_path as string,
            fileName: record.file_name as string,
            mimeType: record.mime_type as string,
            sizeBytes: record.size_bytes as number,
            category: documentCategoryFromDatabase(record.category as string),
            createdAt: record.created_at as string,
          }, ...current.filter((document) => document.id !== record.id)]);

          // A client sent a new document: show it in the bell right away (red dot + list item),
          // without depending on a database trigger.
          if (payload.eventType === "INSERT" && record.uploaded_by !== activeUser.id) {
            const client = clientsById.get(String(record.client_id));
            if (!client) return;
            const documentId = record.id as string;
            const item: NotificationItem = {
              id: `doc-${documentId}`,
              clientId: String(record.client_id),
              documentId,
              clientName: client.name,
              clientCompany: client.company,
              title: "New document received",
              body: `${client.name} sent ${record.file_name as string}`,
              createdAt: record.created_at as string,
              read: false,
            };
            setNotifications((current) =>
              current.some((notification) => notification.documentId === documentId) ? current : [item, ...current]);
          }
        })
        .on("postgres_changes", {
          event: "*",
          schema: "public",
          table: "accountant_private_documents",
          filter: `manager_id=eq.${activeUser.id}`,
        }, () => {
          void fetchManagerAccountantDocuments(activeSupabase)
            .then((accountantDocuments) => {
              setDocuments((current) => [
                ...current.filter((document) => document.source !== "accountant"),
                ...accountantDocuments,
              ].sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt)));
              setDocumentsError("");
            })
            .catch((error: unknown) => {
              setDocumentsError(`Could not refresh accountant submissions. ${error instanceof Error ? error.message : "Unexpected error."}`);
            });
        })

        .on("postgres_changes", {
          event: "*",
          schema: "public",
          table: "client_messages",
        }, (payload) => {
          if (payload.eventType === "DELETE") {
            if (typeof payload.old.id === "string") {
              setMessages((current) => current.filter((message) => message.id !== payload.old.id));
            }
            return;
          }
          if (!isStoredClientMessage(payload.new) || !clientsById.has(String(payload.new.client_id))) return;
          const incoming = messageFromRecord(payload.new);
          setMessages((current) => {
            const next = current.filter((message) => message.id !== incoming.id);
            next.push(incoming);
            return next.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
          });
        });

      if (supportsSystemEvents) {
        realtimeChannel.on("postgres_changes", {
          event: "*",
          schema: "public",
          table: "conversation_system_events",
        }, (payload) => {
          if (payload.eventType === "DELETE") {
            if (typeof payload.old.id === "string") {
              setConversationSystemEvents((current) => current.filter((event) => event.id !== payload.old.id));
            }
            return;
          }
          if (!isStoredConversationSystemEvent(payload.new) || !clientsById.has(String(payload.new.client_id))) return;
          const incoming = systemEventFromRecord(payload.new);
          setConversationSystemEvents((current) => {
            const next = current.filter((event) => event.id !== incoming.id);
            next.push(incoming);
            return next.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
          });
        });
      }

      channel = realtimeChannel.subscribe((status, error) => {
          if (disposed) return;
          if (status === "SUBSCRIBED") setRealtimeError("");
          if (status === "CHANNEL_ERROR") {
            setRealtimeError(`Live notifications are unavailable. ${error?.message ?? status}`);
          }
        });
    }

    void Promise.resolve().then(() => {
      if (disposed) return;
      setNotifications([]);
      setNotificationError("");
      setRealtimeError("");
      setNotificationsLoading(true);
      setDocumentsLoading(true);
      setMessagesLoading(true);
      setInteractiveMessageSchemaAvailable(false);
      setPinSystemEventsAvailable(false);
      setMessageSchemaNotice("");
      setClientsLoading(true);
      setDocumentsError("");
      setMessagesError("");
      return loadWorkspaceRecords();
    }).catch((error: unknown) => {
      if (!disposed) {
        const message = error instanceof Error ? error.message : "Unexpected error.";
        setClientNotice(`Could not load client records. ${message}`);
        setNotificationError(`Could not load notifications. ${message}`);
        setNotificationsLoading(false);
        setMessagesError(`Could not load messages. ${message}`);
        setMessagesLoading(false);
        setClientsLoading(false);
        setClientsLoadFailed(true);
        setDocumentsLoading(false);
      }
    });

    return () => {
      disposed = true;
      if (channel) void activeSupabase.removeChannel(channel);
    };
  }, [authUser, t, workspaceLoadAttempt]);

  const formatPrice = (amount: number) => new Intl.NumberFormat(
    locale === "fr" ? "fr-DZ" : locale === "ar" ? "ar-DZ" : "en-DZ",
    { style: "currency", currency: "DZD", maximumFractionDigits: 0 },
  ).format(amount);
  const formatDisplayPrice = (plan: SubscriptionPlanId, cycle: SubscriptionBillingCycle) => {
    if (displayCurrency === "USD") {
      return `$${getSubscriptionAmountUsd(plan, cycle).toFixed(2)}`;
    }
    if (displayCurrency === "EUR") {
      return `€${getSubscriptionAmountEur(plan, cycle).toFixed(2)}`;
    }
    return formatPrice(SUBSCRIPTION_PLAN_PRICES_DZD[plan][cycle]);
  };
  const activePlan = subscriptionPlans.find((plan) => plan.id === selectedPlan) ?? subscriptionPlans[0];
  const activePrice = billingCycle === "monthly" ? activePlan.monthlyPrice : activePlan.yearlyPrice;
  const savedDeadlinePreviewAt = deadlineClient?.deadlineAt
    ? Date.parse(deadlineClient.deadlineAt)
    : Number.NaN;
  const deadlinePreviewAt = deadlineClient && !deadlineDraftChanged && Number.isFinite(savedDeadlinePreviewAt)
    ? savedDeadlinePreviewAt
    : getLocalDateTimeInputTimestamp(deadlineDate, deadlineTime);

  const displayPrice = paymentCategory === "national" || displayCurrency === "DZD"
    ? formatPrice(activePrice)
    : displayCurrency === "EUR"
      ? `€${getSubscriptionAmountEur(selectedPlan, billingCycle).toFixed(2)}`
      : `$${getSubscriptionAmountUsd(selectedPlan, billingCycle).toFixed(2)}`;

  function handleSkipPayment() {
    setCheckoutError("");
    setTrialRegistration(false);
    if (authUser) {
      setDemoPlanPreview(createDemoPlanPreview(selectedPlan));
      setScreen("app");
      void fetchWorkspaceCode(false);
      return;
    }

    setAuthRole("manager");
    setAuthIntent("registration");
    setOtpSent(false);
    setOtpCode("");
    setAuthNotice("");
    setScreen("auth");
  }

  async function sendEmailOtpCode() {
    setAuthNotice("");
    const email = authIdentifier.trim();
    if (!isValidAuthEmail(email)) {
      setAuthNotice(t("Please enter user@domain.com"));
      return;
    }
    const requestSequence = ++otpRequestSequenceRef.current;
    const wasAlreadySent = otpSent;
    let requestIntent = authIntent;
    let existingAccountSignIn = false;
    setOtpRequestPending(true);
    if (!wasAlreadySent) {
      setOtpCooldown(0);
    }
    try {
      if (trialRegistration && authIntent === "registration" && authRole === "manager") {
        const trialResponse = await fetch("/api/subscription/trial", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email }),
          signal: AbortSignal.timeout(30_000),
        });
        const trialResult = await trialResponse.json() as { error?: unknown; code?: unknown };
        if (requestSequence !== otpRequestSequenceRef.current) return;
        if (!trialResponse.ok) {
          if (trialResult.code === "ACCOUNT_ALREADY_EXISTS") {
            requestIntent = "login";
            existingAccountSignIn = true;
            setAuthIntent("login");
            setTrialRegistration(false);
          } else {
            setAuthNotice(typeof trialResult.error === "string"
              ? trialResult.error
              : t("Could not start the free trial. Please try again."));
            return;
          }
        }
      }

      const response = await fetch("/api/auth/request-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestIntent === "registration" ? { email, role: authRole } : { email }),
        signal: AbortSignal.timeout(45_000),
      });
      const result = await response.json() as { message?: unknown; error?: unknown };
      if (requestSequence !== otpRequestSequenceRef.current) return;
      if (!response.ok) {
        if (response.status === 429) {
          const retryAfterSeconds = Number(response.headers.get("Retry-After"));
          const waitSeconds = Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0
            ? retryAfterSeconds
            : otpResendCooldownSeconds;
          setOtpCooldown(waitSeconds);
          if (wasAlreadySent) {
            savePersistedOtpState(email, true, waitSeconds);
          }
          setAuthNotice(typeof result.error === "string"
            ? result.error
            : t("Please wait a moment before requesting another code."));
        } else {
          if (!wasAlreadySent) {
            setOtpSent(false);
            clearPersistedOtpState();
          }
          setAuthNotice(typeof result.error === "string"
            ? result.error
            : t("Could not send the verification code. Please try again later."));
        }
        return;
      }
      setOtpSent(true);
      setOtpCode("");
      setOtpCooldown(otpResendCooldownSeconds);
      savePersistedOtpState(email, true, otpResendCooldownSeconds);
      setAuthNotice(t(existingAccountSignIn
        ? "Existing account found. A sign-in code was sent to your email."
        : "A six-digit code has been requested. Check your inbox and spam folder."));
    } catch (error: unknown) {
      if (requestSequence !== otpRequestSequenceRef.current) return;
      if (!wasAlreadySent) {
        setOtpSent(false);
        clearPersistedOtpState();
      }
      setAuthNotice(error instanceof DOMException && error.name === "TimeoutError"
        ? t("Could not send the verification code. Please try again later.")
        : error instanceof Error ? error.message : t("Authentication request failed. Please try again."));
    } finally {
      if (requestSequence === otpRequestSequenceRef.current) setOtpRequestPending(false);
    }
  }

  async function verifySupabaseOtp(email: string, token: string) {
    if (otpVerificationInFlightRef.current) return;
    setAuthNotice("");
    if (!isValidAuthEmail(email)) {
      setAuthNotice(t("Please enter user@domain.com"));
      return;
    }
    if (!/^\d{6}$/.test(token)) {
      setAuthNotice(t("Enter the 6-digit code sent to your email."));
      return;
    }

    const supabase = getSupabaseClient();
    if (!supabase) {
      setAuthNotice(t("Supabase isn’t configured. Add the project URL and publishable key to .env.local, then restart the app."));
      return;
    }

    otpVerificationInFlightRef.current = true;
    setAuthBusy(true);
    try {
      const response = await fetch("/api/auth/verify-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, token }),
        signal: AbortSignal.timeout(45_000),
      });
      const result = await response.json() as {
        error?: unknown;
        accessToken?: unknown;
        role?: unknown;
        subscriptionClaimRequired?: unknown;
        workspaces?: Array<{ managerId?: unknown; role?: unknown }>;
      };
      if (!response.ok || typeof result.accessToken !== "string") {
        setAuthNotice(typeof result.error === "string" ? result.error : t("Invalid or expired 6-digit code. Please check and try again."));
        return;
      }
      const workspaces = Array.isArray(result.workspaces) ? result.workspaces : [];
      const verifiedRole = typeof result.role === "string" ? result.role : null;
      window.sessionStorage.setItem(accountantAuthHandoffKey, "1");
      const invite = pendingAccountantInvite
        || new URLSearchParams(window.location.search).get("invite")
        || "";
      const inviteQuery = invite ? `&invite=${encodeURIComponent(invite)}` : "";
      const accountantMembership = workspaces.some((workspace) =>
        String(workspace.role) === "accountant"
      );
      const hasManagerWorkspace = workspaces.some((workspace) => workspace.role === "manager");
      const hasManagerAccess = verifiedRole === "manager"
        || verifiedRole === "platform_admin"
        || hasManagerWorkspace;
      if (authRole === "accountant" || (!hasManagerAccess && (verifiedRole === "accountant" || accountantMembership))) {
        clearPersistedOtpState();
        const hasAccountantWorkspace = workspaces.some((workspace) => String(workspace.role) === "accountant");
        const requireJoin = !invite && !hasAccountantWorkspace;
        if (requireJoin) {
          clearStoredAccountantWorkspace();
        }
        const accountantPath = getAccountantPostAuthPath(
          workspaces as AuthWorkspace[],
          invite,
          requireJoin,
        );
        if (accountantPath.startsWith("/accountant?join=1")) {
          window.sessionStorage.setItem(accountantAuthHandoffKey, "1");
        } else {
          window.sessionStorage.removeItem(accountantAuthHandoffKey);
        }
        await setServerManagedSession(supabase, result.accessToken);
        setOtpSent(false);
        setOtpCode("");
        setOtpCooldown(0);
        window.location.replace(accountantPath);
        return;
      }
      if (workspaces.length > 1 && !hasManagerAccess) {
        clearPersistedOtpState();
        await setServerManagedSession(supabase, result.accessToken);
        setOtpSent(false);
        setOtpCode("");
        setOtpCooldown(0);
        router.replace(`/accountant?switcher=1${inviteQuery}`);
        return;
      }
      if (hasManagerAccess) {
        clearPersistedOtpState();
        if (result.subscriptionClaimRequired === true) setAwaitingPlanVerification(true);
        verifiedAccessTokenRef.current = result.accessToken;
        await setServerManagedSession(supabase, result.accessToken);
        const sessionResult = await supabase.auth.getSession();
        if (sessionResult.error) throw sessionResult.error;
        if (!sessionResult.data.session) {
          throw new Error(t("Could not restore your verified session. Please try again."));
        }

        if (invite) {
          window.history.replaceState(null, "", "/");
        }
        setOtpSent(false);
        setOtpCode("");
        setOtpCooldown(0);
        setAuthNotice("");
        authUserIdRef.current = sessionResult.data.session.user.id;
        setAuthUser(sessionResult.data.session.user);
        setClientsLoading(true);
        setClientsLoadFailed(false);
        setScreen("app");
        return;
      }
      setAuthNotice(t("Could not verify access. Please try again."));
    } catch (error: unknown) {
      setAuthNotice(error instanceof Error ? error.message : t("Authentication request failed. Please try again."));
    } finally {
      otpVerificationInFlightRef.current = false;
      setAuthBusy(false);
    }
  }

  async function submitSupabaseAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!otpSent) {
      await sendEmailOtpCode();
      return;
    }

    await verifySupabaseOtp(authIdentifier.trim(), otpCode.trim());
  }

  function resetOtpStep() {
    otpRequestSequenceRef.current += 1;
    setOtpRequestPending(false);
    setOtpSent(false);
    setOtpCode("");
    setOtpCooldown(0);
    setAuthNotice("");
    clearPersistedOtpState();
  }

  async function signOut() {
    const supabase = getSupabaseClient();
    if (!supabase) {
      setSettingsNotice(t("Supabase isn’t configured. Add the project URL and publishable key to .env.local, then restart the app."));
      return;
    }

    try {
      const response = await fetch("/api/auth/logout", { method: "POST", cache: "no-store" });
      const result = await response.json() as { error?: unknown };
      if (!response.ok) {
        setSettingsNotice(typeof result.error === "string" ? result.error : "Could not securely end the session.");
        return;
      }

      const { error } = await supabase.auth.signOut({ scope: "local" });
      if (error) {
        setSettingsNotice(error.message);
        return;
      }
      setSettingsNotice("");
      setDemoPlanPreview(null);
      setWorkspaceCode("");
      setQrDataUrl("");
      setPublicWorkspaceId("WS-00001");
      setOtpSent(false);
      setOtpCode("");
      setOtpCooldown(0);
      setView("Dashboard");
      setScreen("landing");
    } catch (error: unknown) {
      setSettingsNotice(error instanceof Error ? error.message : t("Authentication request failed. Please try again."));
    }
  }

  function saveWorkspaceName() {
    setWorkspaceName(workspaceName.trim());
    setSettingsNotice(t("Workspace name saved in this demo."));
  }

  const filteredClients = clients.filter((client) =>
    selectedClientId
      ? client.id === selectedClientId
      : `${client.name} ${client.company} ${client.email} ${client.phone} ${client.documentSet}`.toLowerCase().includes(search.toLowerCase())
        && (clientFilter === "all" || client.documentSet === clientFilter),
  );
  const selectedClient = clients.find((client) => client.id === selectedClientId);
  const filteredDocuments = documents.filter((document) => {
    const client = clients.find((item) => item.id === document.clientId);
    const matchesSearch = `${document.fileName} ${client?.name ?? ""} ${client?.company ?? ""} ${document.uploadedByName ?? ""}`
      .toLocaleLowerCase(locale)
      .includes(documentSearch.trim().toLocaleLowerCase(locale));
    const matchesCategory = documentCategory === "all" || document.category === documentCategory;
    const matchesClient = documentClientId === null || document.clientId === documentClientId;
    return matchesSearch && matchesCategory && matchesClient;
  });
  const documentCountsByClient = new Map<string, number>();
  for (const document of documents) {
    if (!document.clientId) continue;
    documentCountsByClient.set(document.clientId, (documentCountsByClient.get(document.clientId) ?? 0) + 1);
  }
  const realRequests: DocumentRequest[] = clients.map((client, index) => {
    const clientId = client.id ?? String(index);
    const uploadedCount = client.id ? (documentCountsByClient.get(client.id) ?? 0) : 0;
    const isNudged = nudgedClients.has(client.email);
    const hasDeadline = client.deadlineAt !== null;
    const isOverdue = currentTime !== null
      && client.deadlineAt !== null
      && Date.parse(client.deadlineAt) <= currentTime
      && uploadedCount === 0;
    const status: RequestStatus = uploadedCount > 0
      ? "Documents submitted"
      : isOverdue
        ? "Overdue"
        : hasDeadline
          ? "Deadline set"
          : isNudged
            ? "Nudge sent"
            : "Awaiting client action";
    return {
      id: clientId,
      clientId,
      client: client.name,
      detail: client.company,
      service: client.documentSet,
      progress: uploadedCount > 0 ? 100 : 0,
      status,
      deadlineAt: client.deadlineAt,
      deadlineNotificationError: client.deadlineNotificationStatus === "failed"
        ? client.deadlineNotificationError
        : null,
    };
  });
  const waitingClientsCount = clients.filter((client) => client.id && (documentCountsByClient.get(client.id) ?? 0) === 0).length;
  const uploadedClientsCount = Math.max(0, clients.length - waitingClientsCount);
  const filteredRequests = realRequests.filter((request) =>
    `${request.client} ${request.detail ?? ""} ${request.service}`.toLowerCase().includes(search.toLowerCase()),
  );
  const customDocumentTypes = documentTypes.filter((type) => !type.isDefault);
  const documentCategoryLabel = (category: string) => {
    const match = documentTypes.find((item) => item.value === category || item.label.toLowerCase() === category.toLowerCase());
    if (match) return match.isDefault ? t(match.label) : match.label;
    if (defaultDocumentTypeLabels[category]) return t(defaultDocumentTypeLabels[category]);
    return category.replace(/_/g, " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
  };
  const documentCategoryOptions = new Map(
    documentTypes.map((option) => [
      option.value,
      {
        value: option.value,
        label: option.isDefault ? t(option.label) : option.label,
      },
    ]),
  );
  for (const document of documents) {
    const category = document.category.trim();
    if (category && !documentCategoryOptions.has(category)) {
      documentCategoryOptions.set(category, {
        value: category,
        label: documentCategoryLabel(category),
      });
    }
  }
  const documentShareMessage = documentShareDraft
    ? `${documentShareDraft.label} · ${documentShareDraft.fileType}`
    : "";
  const realUploads = documents
    .slice()
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map((document) => {
      const client = clients.find((item) => item.id === document.clientId);
      return {
        id: document.id,
        clientId: document.clientId,
        client: client?.company || client?.name || t("Workspace"),
        uploadedByName: document.uploadedByName,
        file: document.fileName,
        createdAt: document.createdAt,
        kind: documentCategoryLabel(document.category),
      };
    });
  const selectedMessageClient = clients.find((client) => client.id === selectedMessageClientId);
  const pinnedMessagesForSelectedClient = messages
    .filter((message): message is ClientMessage & { pinnedAt: string } => (
      message.clientId === selectedMessageClientId && message.pinnedAt !== null
    ))
    .sort((a, b) => (Date.parse(a.pinnedAt) - Date.parse(b.pinnedAt)) || (Date.parse(a.createdAt) - Date.parse(b.createdAt)))
    .slice(0, 3);
  const selectedPinnedMessageIndex = pinnedMessagesForSelectedClient.findIndex(
    (message) => selectedPinnedMessage !== null
      && message.id === selectedPinnedMessage.messageId
      && message.clientId === selectedPinnedMessage.clientId,
  );
  const activePinnedMessageIndex = selectedPinnedMessageIndex >= 0 ? selectedPinnedMessageIndex : 0;
  const pinnedMessageForSelectedClient = pinnedMessagesForSelectedClient[activePinnedMessageIndex] ?? null;
  const messagesForSelectedClient = messages
    .filter((message) => message.clientId === selectedMessageClientId)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const messageBeingEdited = messages.find((message) => message.id === editingMessageId) ?? null;
  const systemEventsForSelectedClient = conversationSystemEvents
    .filter((event) => event.clientId === selectedMessageClientId);
  const conversationTimeline: ConversationTimelineEntry[] = [
    ...messagesForSelectedClient.map((message) => ({
      kind: "message" as const,
      id: message.id,
      createdAt: message.createdAt,
      message,
    })),
    ...systemEventsForSelectedClient.map((event) => ({
      kind: "system-event" as const,
      id: event.id,
      createdAt: event.createdAt,
      event,
    })),
  ].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const replyingToMessage = messages.find((message) => message.id === replyingToMessageId);
  const unreadMessagesByClient = new Map<string, number>();
  const latestMessageByClient = new Map<string, ClientMessage>();
  for (const message of messages) {
    latestMessageByClient.set(message.clientId, message);
    if ((message.senderId !== authUser?.id || message.senderRole !== "manager") && !message.managerReadAt) {
      unreadMessagesByClient.set(message.clientId, (unreadMessagesByClient.get(message.clientId) ?? 0) + 1);
    }
  }
  const filteredMessageClients = clients.filter((client) => {
    const lastMessage = client.id ? latestMessageByClient.get(client.id) : undefined;
    return `${client.name} ${client.company} ${lastMessage?.body ?? ""}`
      .toLocaleLowerCase(locale)
      .includes(messageSearch.trim().toLocaleLowerCase(locale));
  });

  async function persistDocumentTypeOption(option: DocumentTypeOption) {
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error("Supabase is not configured.");
    const accessToken = await getServerManagedAccessToken(supabase);
    if (!accessToken) throw new Error("Sign in again to manage workspace document types.");
    const response = await fetch("/api/workspace/document-types", {
      method: "POST",
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ type: option }),
    });
    const result = await response.json() as { data?: unknown; error?: string };
    if (!response.ok || !Array.isArray(result.data)) {
      throw new Error(result.error || "Could not save this workspace document type.");
    }
    const sharedTypes = parseDocumentTypeOptions(result.data);
    if (!sharedTypes) throw new Error("The shared document type list is invalid.");
    setDocumentTypes(sharedTypes);
  }

  async function persistDocumentTypes(nextTypes: DocumentTypeOption[]) {
    const newType = nextTypes.find((option) => !documentTypes.some((current) => current.value === option.value));
    if (!newType) return;
    const supabase = getSupabaseClient();
    if (!supabase) throw new Error("Supabase is not configured.");
    const accessToken = await getServerManagedAccessToken(supabase);
    if (!accessToken) throw new Error("Sign in again to manage workspace document types.");
    const response = await fetch("/api/workspace/document-types", {
      method: "POST",
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ type: newType }),
    });
    const result = await response.json() as { data?: unknown; error?: string };
    if (!response.ok || !Array.isArray(result.data)) {
      throw new Error(result.error || "Could not save this workspace document type.");
    }
    const sharedTypes = parseDocumentTypeOptions(result.data);
    if (!sharedTypes) throw new Error("The shared document type list is invalid.");
    setDocumentTypes(sharedTypes);
    try {
      if (authUser) {
        window.localStorage.setItem(`autolyn-document-types-${authUser.id}`, JSON.stringify(sharedTypes));
      }
    } catch (storageError: unknown) {
      console.warn("Could not cache shared workspace document types:", storageError);
    }
  }

  async function addDocumentType(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const label = newDocumentTypeName.trim();
    if (!label) return;
    const normalized = label.toLocaleLowerCase(locale);
    const duplicate = normalized === "all"
      || normalized === t("All").toLocaleLowerCase(locale)
      || documentTypes.some((item) =>
        item.value !== editingDocumentType?.value &&
        item.label.toLocaleLowerCase(locale) === normalized
        || (item.isDefault && t(item.label).toLocaleLowerCase(locale) === normalized));
    if (duplicate) {
      setDocumentTypeFormError(t("This document type already exists."));
      return;
    }
    const description = newDocumentTypeDescription.trim();
    const nextOption: DocumentTypeOption = {
      value: editingDocumentType?.value ?? createDocumentTypeValue(label, documentTypes),
      label,
      ...(description ? { description } : {}),
      color: documentTypeColors[documentTypes.length % documentTypeColors.length],
    };
    try {
      if (editingDocumentType) {
        await persistDocumentTypeOption(nextOption);
      } else {
        await persistDocumentTypes([...documentTypes, nextOption]);
      }
      setNewDocumentTypeName("");
      setNewDocumentTypeDescription("");
      setDocumentTypeFormError("");
      setShowAddTypeModal(false);
      setEditingDocumentType(null);
      setDocumentNotice("");
    } catch (saveError: unknown) {
      setDocumentTypeFormError(saveError instanceof Error
        ? saveError.message
        : "Could not save this workspace document type.");
    }
  }

  async function removeDocumentType(value: string) {
    const removedType = documentTypes.find((item) => item.value === value);
    try {
      const supabase = getSupabaseClient();
      if (!supabase) throw new Error("Supabase is not configured.");
      const accessToken = await getServerManagedAccessToken(supabase);
      if (!accessToken) throw new Error("Sign in again to manage workspace document types.");
      const response = await fetch("/api/workspace/document-types", {
        method: "DELETE",
        cache: "no-store",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ value }),
      });
      const result = await response.json() as { data?: unknown; error?: string };
      if (!response.ok || !Array.isArray(result.data)) {
        throw new Error(result.error || "Could not remove this workspace document type.");
      }
      const sharedTypes = parseDocumentTypeOptions(result.data);
      if (!sharedTypes) throw new Error("The shared document type list is invalid.");
      setDocumentTypes(sharedTypes);
      try {
        if (authUser) {
          window.localStorage.setItem(`autolyn-document-types-${authUser.id}`, JSON.stringify(sharedTypes));
        }
      } catch (storageError: unknown) {
        console.warn("Could not cache shared workspace document types:", storageError);
      }
    } catch (removeError: unknown) {
      setDocumentNotice(removeError instanceof Error
        ? `Could not remove this document type. ${removeError.message}`
        : "Could not remove this document type.");
      return;
    }
    if (documentCategory === value) setDocumentCategory("all");
    if (removedType && clientFilter === removedType.label) setClientFilter("all");
    if (removedType && newService === removedType.label && !showRequestForm) setNewService("");
    setDocumentTypeToDelete(null);
    setDocumentNotice("");
  }

  function markNotificationsAsRead(notificationId?: string) {
    const updatedNotifications = notifications.map((notification) => ({
      ...notification,
      read: notification.read || notificationId === undefined || notification.id === notificationId,
    }));
    setNotifications(updatedNotifications);
    const workspaceId = notificationId?.startsWith("workspace-")
      ? notificationId.slice("workspace-".length)
      : null;
    const workspaceTargets = workspaceNotifications.filter((notification) =>
      !notification.is_read
      && (notificationId === undefined || notification.id === workspaceId)
    );
    if (workspaceTargets.length > 0) {
      setWorkspaceNotifications((current) => current.map((notification) =>
        workspaceTargets.some((target) => target.id === notification.id)
          ? { ...notification, is_read: true }
          : notification
      ));
      void (async () => {
        try {
          const supabase = getSupabaseClient();
          if (!supabase) throw new Error("Supabase is not configured.");
          const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
          if (sessionError) throw sessionError;
          if (!sessionData.session) throw new Error("Your session expired. Sign in again to update notification status.");
          const response = await fetch("/api/team/notifications", {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${sessionData.session.access_token}`,
            },
            body: JSON.stringify(workspaceId ? { id: workspaceId } : {}),
          });
          const result = await response.json() as { error?: string };
          if (!response.ok) throw new Error(result.error || "Could not mark workspace notifications as read.");
        } catch (error: unknown) {
          setWorkspaceNotifications((current) => current.map((notification) =>
            workspaceTargets.some((target) => target.id === notification.id)
              ? { ...notification, is_read: false }
              : notification
          ));
          setWorkspaceNotificationError(error instanceof Error ? error.message : "Could not mark workspace notifications as read.");
        }
      })();
    }
    if (!authUser) return;

    try {
      window.localStorage.setItem(
        `autolyn-read-notifications-${authUser.id}`,
        JSON.stringify(updatedNotifications.filter((notification) => notification.read).map((notification) => notification.id)),
      );
      setNotificationError("");
    } catch (error: unknown) {
      setNotificationError(error instanceof Error ? `Could not save notification read state. ${error.message}` : "Could not save notification read state.");
    }
  }

  const markConversationRead = useCallback(async (clientId: string) => {
    if (!authUser) return;
    const hasUnreadIncomingMessage = messages.some((message) =>
      message.clientId === clientId
      && (message.senderId !== authUser.id || message.senderRole !== "manager")
      && !message.managerReadAt
    );
    if (!hasUnreadIncomingMessage) return;

    const supabase = getSupabaseClient();
    if (!supabase) {
      setMessagesError(t("Supabase isn’t configured. Add the project URL and publishable key to .env.local, then restart the app."));
      return;
    }
    try {
      const accessToken = await getServerManagedAccessToken(supabase);
      if (!accessToken) throw new Error(t("Sign in again to load your clients."));
      const response = await fetch("/api/messages/read", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ clientId }),
        signal: AbortSignal.timeout(messageRequestTimeoutMs),
      });
      const result: unknown = await response.json();
      if (!response.ok) {
        throw new Error(getApiErrorMessage(result) ?? t("Could not mark messages as read."));
      }

      const readAt = new Date().toISOString();
      setMessages((current) => current.map((message) => (
        message.clientId === clientId
        && (message.senderId !== authUser.id || message.senderRole !== "manager")
        && !message.managerReadAt
          ? { ...message, managerReadAt: readAt }
          : message
      )));
      setMessagesError("");
    } catch (error: unknown) {
      setMessagesError(`${t("Could not mark messages as read.")} ${error instanceof Error ? error.message : "Unexpected error."}`);
    }
  }, [authUser, messages, t]);

  const refreshMessagesFromServer = useCallback(async () => {
    if (!authUser) return;
    const supabase = getSupabaseClient();
    if (!supabase) return;
    const requestSeq = ++messagesFetchSeqRef.current;
    try {
      const accessToken = await getServerManagedAccessToken(supabase);
      if (!accessToken) return;
      const response = await fetch("/api/messages", {
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: "no-store",
        signal: AbortSignal.timeout(messageRequestTimeoutMs),
      });
      const result = await response.json() as {
        data?: unknown;
        events?: unknown;
      };
      if (!response.ok || !Array.isArray(result.data)) return;
      if (requestSeq !== messagesFetchSeqRef.current) return;
      const serverMessages = result.data.filter(isStoredClientMessage).map(messageFromRecord);
      setMessages(() => {
        const extras = new Map<string, ClientMessage>();
        for (const msg of pendingClientMessagesRef.current.values()) extras.set(msg.id, msg);
        for (const msg of recentlySavedClientMessagesRef.current.values()) extras.set(msg.id, msg);
        for (const msg of serverMessages) extras.delete(msg.id);
        return [...serverMessages, ...extras.values()]
          .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
      });
      if (Array.isArray(result.events)) {
        setConversationSystemEvents(result.events.filter(isStoredConversationSystemEvent).map(systemEventFromRecord));
      }
    } catch {
      // Keep current messages visible on transient polling failures.
    }
  }, [authUser]);

  useEffect(() => {
    if (!authUser || view !== "Messages") return;
    const refreshOnReturn = () => {
      if (document.visibilityState === "visible") {
        void refreshMessagesFromServer();
      }
    };
    void refreshMessagesFromServer();
    const interval = window.setInterval(() => {
      void refreshMessagesFromServer();
    }, 2500);
    window.addEventListener("focus", refreshOnReturn);
    document.addEventListener("visibilitychange", refreshOnReturn);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refreshOnReturn);
      document.removeEventListener("visibilitychange", refreshOnReturn);
    };
  }, [authUser, refreshMessagesFromServer, view]);

  useEffect(() => {
    if (view !== "Messages" || !selectedMessageClientId) return;
    void markConversationRead(selectedMessageClientId);
  }, [markConversationRead, selectedMessageClientId, view]);

  function openConversation(clientId: string) {
    setMessagesError("");
    setSelectedMessageClientId(clientId);
    setEditingMessageId(null);
    setMessageDraft("");
    setReplyingToMessageId(null);
    setMessageInfoId(null);
    setForwardingMessageId(null);
    setOpenMessageActionsId(null);
    setConfirmingDeleteMessageId(null);
    setView("Messages");
    void markConversationRead(clientId);
  }

  async function copyMessage(message: ClientMessage) {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard access is unavailable in this browser.");
      await navigator.clipboard.writeText(message.body);
      setOpenMessageActionsId(null);
      setMessagesToast(t("Copied"));
      window.setTimeout(() => setMessagesToast(""), 1800);
    } catch (error: unknown) {
      setMessagesError(error instanceof Error ? error.message : "Could not copy this message.");
    }
  }

  async function toggleMessagePin(message: ClientMessage, confirmReplacement = false) {
    const supabase = getSupabaseClient();
    if (!supabase) {
      setMessagesError(t("Supabase isn’t configured. Add the project URL and publishable key to .env.local, then restart the app."));
      return;
    }
    if (pinningMessageId) return;

    messagesFetchSeqRef.current += 1;
    const shouldPin = !message.pinnedAt;
    const pinnedMessagesInConversation = messages
      .filter((item): item is ClientMessage & { pinnedAt: string } => (
        item.clientId === message.clientId && item.pinnedAt !== null
      ))
      .sort((a, b) => Date.parse(a.pinnedAt) - Date.parse(b.pinnedAt));
    if (shouldPin && pinnedMessagesInConversation.length >= 3 && !confirmReplacement) {
      setPinReplacementMessage(message);
      setOpenMessageActionsId(null);
      setMessagesError("");
      return;
    }

    const oldestPinnedMessage = shouldPin && confirmReplacement && pinnedMessagesInConversation.length >= 3
      ? pinnedMessagesInConversation[0]
      : null;
    const previousSelectedPinnedMessage = selectedPinnedMessage;
    const optimisticPinnedAt = shouldPin ? new Date().toISOString() : null;
    setPinningMessageId(message.id);
    setMessagesError("");
    setPinReplacementMessage(null);
    if (shouldPin) setSelectedPinnedMessage({ clientId: message.clientId, messageId: message.id });
    setMessages((current) => current.map((item) => {
      if (item.id === oldestPinnedMessage?.id) return { ...item, pinnedAt: null };
      if (item.id === message.id) return { ...item, pinnedAt: optimisticPinnedAt };
      return item;
    }));
    setOpenMessageActionsId(null);
    try {
      const accessToken = await getServerManagedAccessToken(supabase);
      if (!accessToken) throw new Error(t("Sign in again to manage your messages."));
      const response = await fetch("/api/messages", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          message_id: message.id,
          pinned: shouldPin,
          ...(shouldPin && confirmReplacement ? { replace_oldest: true } : {}),
        }),
        signal: AbortSignal.timeout(messageRequestTimeoutMs),
      });
      const result = await response.json() as {
        data?: unknown;
        error?: unknown;
        replaced_message_id?: unknown;
        system_event?: unknown;
      };
      if (!response.ok) {
        if (response.status === 409 && shouldPin && !confirmReplacement) {
          setMessages((current) => current.map((item) => item.id === message.id
            ? { ...item, pinnedAt: message.pinnedAt }
            : item));
          setSelectedPinnedMessage(previousSelectedPinnedMessage);
          setPinReplacementMessage(message);
          return;
        }
        throw new Error(getApiErrorMessage(result) ?? "Could not update the message pin.");
      }
      const updatedRecord = result.data && typeof result.data === "object"
        ? result.data as Record<string, unknown>
        : null;
      if (
        !updatedRecord
        || updatedRecord.id !== message.id
        || (typeof updatedRecord.pinned_at !== "string" && updatedRecord.pinned_at !== null)
      ) {
        throw new Error("The database did not confirm the message pin was updated.");
      }
      const pinnedAt = updatedRecord.pinned_at;
      const replacedMessageId = typeof result.replaced_message_id === "string"
        ? result.replaced_message_id
        : null;
      if (isStoredConversationSystemEvent(result.system_event)) {
        const incomingEvent = systemEventFromRecord(result.system_event);
        setConversationSystemEvents((current) => [
          ...current.filter((event) => event.id !== incomingEvent.id),
          incomingEvent,
        ].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)));
      }
      messagesFetchSeqRef.current += 1;
      setMessages((current) => current.map((item) => {
        if (item.id === message.id) return { ...item, pinnedAt };
        if (item.id === replacedMessageId) return { ...item, pinnedAt: null };
        if (item.id === oldestPinnedMessage?.id && oldestPinnedMessage.id !== replacedMessageId) {
          return { ...item, pinnedAt: oldestPinnedMessage.pinnedAt };
        }
        return item;
      }));
      setMessagesToast(t(pinnedAt ? "Pinned" : "Unpin"));
      window.setTimeout(() => setMessagesToast(""), 1800);
    } catch (error: unknown) {
      setMessages((current) => current.map((item) => {
        if (item.id === message.id) return { ...item, pinnedAt: message.pinnedAt };
        if (item.id === oldestPinnedMessage?.id) {
          return { ...item, pinnedAt: oldestPinnedMessage.pinnedAt };
        }
        return item;
      }));
      setSelectedPinnedMessage(previousSelectedPinnedMessage);
      setMessagesError(error instanceof Error ? error.message : "Could not update the pinned message.");
    } finally {
      setPinningMessageId(null);
    }
  }

  function jumpToMessage(messageId: string) {
    const history = messagesChatHistoryRef.current;
    const target = document.getElementById(`message-${messageId}`);
    if (!history || !target) return;

    const historyBounds = history.getBoundingClientRect();
    const targetBounds = target.getBoundingClientRect();
    const targetTop = history.scrollTop
      + targetBounds.top
      - historyBounds.top
      - (history.clientHeight - targetBounds.height) / 2;
    history.scrollTo({ top: targetTop, behavior: "smooth" });
    if (pinnedMessageHighlightTimeoutRef.current !== null) {
      window.clearTimeout(pinnedMessageHighlightTimeoutRef.current);
    }
    setHighlightedPinnedMessageId(messageId);
    pinnedMessageHighlightTimeoutRef.current = window.setTimeout(() => {
      setHighlightedPinnedMessageId(null);
      pinnedMessageHighlightTimeoutRef.current = null;
    }, 1800);
  }

  function advancePinnedMessage() {
    if (pinnedMessagesForSelectedClient.length === 0) return;
    const nextIndex = pinnedMessagesForSelectedClient.length === 1
      ? activePinnedMessageIndex
      : (activePinnedMessageIndex + 1) % pinnedMessagesForSelectedClient.length;
    const nextMessage = pinnedMessagesForSelectedClient[nextIndex];
    setSelectedPinnedMessage({ clientId: nextMessage.clientId, messageId: nextMessage.id });
    jumpToMessage(nextMessage.id);
  }

  async function forwardMessageToClient(message: ClientMessage, client: Client) {
    if (!authUser || !client.id || forwardingToClientId) return;
    const supabase = getSupabaseClient();
    if (!supabase) {
      setMessagesError(t("Supabase isn’t configured. Add the project URL and publishable key to .env.local, then restart the app."));
      return;
    }

    setForwardingToClientId(client.id);
    setMessagesError("");
    const createdAt = new Date().toISOString();
    const optimisticId = `pending-forward-${createdAt}`;
    const optimisticMessage: ClientMessage = {
      id: optimisticId,
      clientId: client.id,
      senderId: authUser.id,
      senderRole: "manager",
      body: message.body,
      createdAt,
      managerReadAt: createdAt,
      clientReadAt: null,
      replyToMessageId: null,
      forwardedFromMessageId: message.id,
      pinnedAt: null,
    };
    pendingMessageScrollRef.current = { clientId: client.id, messageId: optimisticId };
    setMessages((current) => [...current, optimisticMessage]);
    try {
      const { data, error } = await supabase
        .from("client_messages")
        .insert({
          client_id: client.id,
          sender_id: authUser.id,
          sender_role: "manager",
          body: message.body,
          forwarded_from_message_id: message.id,
        })
        .select(interactiveMessageSchemaAvailable ? clientMessageColumns : baseClientMessageColumns)
        .single();
      if (error) throw new Error(error.message);
      if (!isStoredClientMessage(data)) throw new Error("The forwarded message response was invalid.");
      const savedMessage = messageFromRecord(data);
      if (pendingMessageScrollRef.current?.messageId === optimisticId) {
        pendingMessageScrollRef.current = { clientId: client.id, messageId: savedMessage.id };
      }
      setMessages((current) => [...current.filter((item) => item.id !== optimisticId && item.id !== savedMessage.id), savedMessage]
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)));
      setSelectedMessageClientId(client.id);
      setOpenMessageActionsId(null);
      setForwardingMessageId(null);
      setMessagesToast(t("Forwarded"));
      window.setTimeout(() => setMessagesToast(""), 1800);
    } catch (error: unknown) {
      if (pendingMessageScrollRef.current?.messageId === optimisticId) {
        pendingMessageScrollRef.current = null;
      }
      setMessages((current) => current.filter((item) => item.id !== optimisticId));
      setMessagesError(error instanceof Error ? error.message : "Could not forward this message.");
    } finally {
      setForwardingToClientId(null);
    }
  }

  function editMessage(message: ClientMessage) {
    setEditingMessageId(message.id);
    setMessageDraft(message.body);
    setOpenMessageActionsId(null);
    setConfirmingDeleteMessageId(null);
    setMessagesError("");
    setReplyingToMessageId(null);
    messageComposerRef.current?.focus();
  }

  function cancelMessageEdit() {
    setEditingMessageId(null);
    setMessageDraft("");
    setMessagesError("");
  }

  async function saveMessageEdit(message: ClientMessage) {
    const body = messageDraft.trim();
    if (!authUser || !body || savingMessageEdit) return;
    if (body.length > 4000) {
      setMessagesError(t("Messages must be 4,000 characters or fewer."));
      return;
    }

    const supabase = getSupabaseClient();
    if (!supabase) {
      setMessagesError(t("Supabase isn’t configured. Add the project URL and publishable key to .env.local, then restart the app."));
      return;
    }

    setSavingMessageEdit(true);
    setMessagesError("");
    try {
      const { data, error } = await supabase
        .from("client_messages")
        .update({ body, content: body })
        .eq("id", message.id)
        .eq("sender_id", authUser.id)
        .eq("sender_role", "manager")
        .select(interactiveMessageSchemaAvailable ? clientMessageColumns : baseClientMessageColumns)
        .single();
      if (error) throw new Error(error.message);
      if (!isStoredClientMessage(data)) throw new Error("The updated message response was invalid.");
      const updatedMessage = messageFromRecord(data);
      setMessages((current) => current.map((item) => item.id === message.id ? updatedMessage : item));
      setEditingMessageId(null);
      setMessageDraft("");
      setEditedMessageIds((current) => new Set(current).add(message.id));
    } catch (error: unknown) {
      setMessagesError(error instanceof Error ? error.message : t("Could not update this message."));
    } finally {
      setSavingMessageEdit(false);
    }
  }

  async function deleteMessage(message: ClientMessage) {
    if (!authUser || deletingMessageId) return;

    const supabase = getSupabaseClient();
    if (!supabase) {
      setMessagesError(t("Supabase isn’t configured. Add the project URL and publishable key to .env.local, then restart the app."));
      return;
    }

    setDeletingMessageId(message.id);
    setMessagesError("");
    setMessages((current) => current.filter((item) => item.id !== message.id));
    setConfirmingDeleteMessageId(null);
    setOpenMessageActionsId(null);
    try {
      const accessToken = await getServerManagedAccessToken(supabase);
      if (!accessToken) throw new Error(t("Sign in again to manage your messages."));
      const response = await fetch("/api/messages", {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ message_id: message.id }),
        signal: AbortSignal.timeout(messageRequestTimeoutMs),
      });
      const result = await response.json() as { data?: unknown; error?: unknown };
      if (!response.ok) {
        throw new Error(getApiErrorMessage(result) ?? t("Could not delete this message."));
      }
      const deletedRecord = result.data && typeof result.data === "object"
        ? result.data as Record<string, unknown>
        : null;
      if (!deletedRecord || deletedRecord.id !== message.id) {
        throw new Error(t("The database did not confirm the message was deleted."));
      }
      if (editingMessageId === message.id) {
        setEditingMessageId(null);
        setMessageDraft("");
      }
    } catch (error: unknown) {
      setMessages((current) => (
        current.some((item) => item.id === message.id)
          ? current
          : [...current, message].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      ));
      setMessagesError(error instanceof Error ? error.message : t("Could not delete this message."));
    } finally {
      setDeletingMessageId(null);
    }
  }

  async function sendMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (editingMessageId) {
      const message = messages.find((item) => item.id === editingMessageId);
      if (!message) {
        cancelMessageEdit();
        return;
      }
      await saveMessageEdit(message);
      return;
    }

    const messageText = messageDraft.trim();
    const selectedClient = clients.find((client) => client.id === selectedMessageClientId);
    const replyToMessageId = replyingToMessageId;
    if (sendingMessage || clientsLoading || !messageText || !selectedClient?.id || !authUser) return;
    if (messageText.length > 4000) {
      setMessagesError(t("Messages must be 4,000 characters or fewer."));
      return;
    }
    const supabase = getSupabaseClient();
    if (!supabase) {
      setMessagesError(t("Supabase isn’t configured. Add the project URL and publishable key to .env.local, then restart the app."));
      return;
    }

    messagesFetchSeqRef.current += 1;
    setSendingMessage(true);
    setMessagesError("");
    const optimisticId = `pending-${Date.now()}`;
    const optimisticCreatedAt = new Date().toISOString();
    const optimisticMessage: ClientMessage = {
      id: optimisticId,
      clientId: selectedClient.id,
      senderId: authUser.id,
      senderRole: "manager",
      body: messageText,
      createdAt: optimisticCreatedAt,
      managerReadAt: optimisticCreatedAt,
      clientReadAt: null,
      replyToMessageId,
      forwardedFromMessageId: null,
      pinnedAt: null,
    };
    pendingClientMessagesRef.current.set(optimisticId, optimisticMessage);
    pendingMessageScrollRef.current = { clientId: selectedClient.id, messageId: optimisticId };
    setMessages((current) => [...current, optimisticMessage]
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)));
    setMessageDraft("");
    try {
      const accessToken = await getServerManagedAccessToken(supabase);
      if (!accessToken) throw new Error(t("Sign in again to load your clients."));
      const response = await fetch("/api/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          client_id: selectedClient.id,
          body: messageText,
          includeInteractiveColumns: interactiveMessageSchemaAvailable,
          ...(interactiveMessageSchemaAvailable && replyToMessageId
            ? { reply_to_message_id: replyToMessageId }
            : {}),
        }),
        signal: AbortSignal.timeout(messageRequestTimeoutMs),
      });
      const result = await response.json() as { data?: unknown; error?: unknown };
      if (!response.ok) {
        throw new Error(getApiErrorMessage(result) ?? t("Could not send this message."));
      }
      const savedRecord = result.data && typeof result.data === "object"
        ? result.data as Record<string, unknown>
        : null;
      if (
        !savedRecord
        || !isStoredClientMessage(savedRecord)
        || typeof savedRecord.conversation_id !== "string"
        || savedRecord.content !== messageText
      ) {
        throw new Error(t("Supabase did not confirm the message was saved to its conversation."));
      }
      const savedMessage = messageFromRecord(savedRecord);
      pendingClientMessagesRef.current.delete(optimisticId);
      recentlySavedClientMessagesRef.current.set(savedMessage.id, savedMessage);
      window.setTimeout(() => {
        recentlySavedClientMessagesRef.current.delete(savedMessage.id);
      }, 20_000);
      messagesFetchSeqRef.current += 1;
      if (pendingMessageScrollRef.current?.messageId === optimisticId) {
        pendingMessageScrollRef.current = { clientId: selectedClient.id, messageId: savedMessage.id };
      }
      setMessages((current) => [...current.filter((item) => item.id !== optimisticId && item.id !== savedMessage.id), savedMessage]
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)));
      setReplyingToMessageId(null);
    } catch (error: unknown) {
      pendingClientMessagesRef.current.delete(optimisticId);
      if (pendingMessageScrollRef.current?.messageId === optimisticId) {
        pendingMessageScrollRef.current = null;
      }
      setMessages((current) => current.filter((item) => item.id !== optimisticId));
      setMessageDraft((current) => current || messageText);
      setMessagesError(error instanceof Error ? error.message : t("Could not send this message."));
    } finally {
      setSendingMessage(false);
    }
  }

  async function shareDocument(fileDocument: ClientDocument) {
    setDocumentsError("");
    setDocumentNotice("");
    if (!rememberEmailProvider) setEmailProvider("gmail");
    const documentId = fileDocument.id.startsWith("accountant:")
      ? fileDocument.id.slice("accountant:".length)
      : fileDocument.id;
    const source = fileDocument.source === "accountant" ? "accountant" : "client";
    const associatedClient = fileDocument.clientId
      ? clients.find((client) => client.id === fileDocument.clientId)
      : undefined;
    const uploadedByName = fileDocument.uploadedByName?.trim()
      || (fileDocument.uploadedBy === authUser?.id ? profileName : associatedClient?.name)
      || profileName;
    if (copiedLinkTimerRef.current !== null) {
      window.clearTimeout(copiedLinkTimerRef.current);
      copiedLinkTimerRef.current = null;
    }
    setDocumentShareDraft({
      documentId,
      source,
      fileName: fileDocument.fileName,
      label: documentCategoryLabel(fileDocument.category),
      uploadedByName,
      fileType: documentFileType(fileDocument.fileName, fileDocument.mimeType),
      url: "",
      linkError: "",
    });
    setShareEmail("");
    setSharePhone("");
    setShareEmailNotice("");
    setShareEmailError("");
    setSharePhoneError("");
    setShareWhatsAppNotice("");
    setShareWhatsAppError("");
    setShareCopyError("");
    setSecureLinkCopied(false);

    try {
      const supabase = getSupabaseClient();
      if (!supabase) {
        throw new Error(t("Supabase isn’t configured. Add the project URL and publishable key to .env.local, then restart the app."));
      }
      const accessToken = await getServerManagedAccessToken(supabase);
      if (!accessToken) throw new Error(t("Sign in again to share this document."));

      const response = await fetch("/api/documents/share-links", {
        method: "POST",
        cache: "no-store",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ documentId, source }),
      });
      const result = await response.json() as {
        data?: { url?: string };
        error?: string;
      };
      if (!response.ok || !result.data?.url) {
        throw new Error(result.error || "Could not create a fresh document link.");
      }
      const shareUrl = result.data.url;

      setDocumentShareDraft((current) => current?.documentId === documentId && current.source === source
        ? { ...current, url: shareUrl }
        : current);
    } catch (error: unknown) {
      const linkError = error instanceof Error
        ? `${t("Could not create the secure share link.")} ${error.message}`
        : t("Could not create the secure share link.");
      setDocumentShareDraft((current) => current?.documentId === documentId && current.source === source
        ? { ...current, linkError }
        : current);
    }
  }

  function closeDocumentShareDialog() {
    setDocumentShareDraft(null);
  }

  function selectEmailProvider(provider: EmailProvider) {
    setEmailProvider(provider);
    setShareEmailError("");
    if (!rememberEmailProvider) return;
    try {
      window.localStorage.setItem(emailProviderStorageKey, provider);
    } catch (error: unknown) {
      console.warn("Could not save the selected email provider:", error);
      setShareEmailError(t("Could not save your email provider preference."));
    }
  }

  function setRememberEmailProviderPreference(remember: boolean) {
    setRememberEmailProvider(remember);
    setShareEmailError("");
    try {
      if (remember) {
        window.localStorage.setItem(emailProviderStorageKey, emailProvider);
      } else {
        window.localStorage.removeItem(emailProviderStorageKey);
      }
    } catch (error: unknown) {
      console.warn("Could not update the saved email provider preference:", error);
      setShareEmailError(t("Could not save your email provider preference."));
    }
  }

  function sendDocumentViaEmail() {
    const draft = documentShareDraft;
    if (!draft || sendingDocumentEmail) return;
    const email = shareEmail.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setShareEmailError(t("Enter a valid email address."));
      return;
    }
    if (!managerAccessToken) {
      setShareEmailError(t("Sign in again to share this document."));
      return;
    }

    setShareEmailError("");
    setDocumentsError("");
    setShareEmailNotice("");
    setDocumentNotice("");
    setSendingDocumentEmail(true);

    const formData = new FormData();
    formData.set("email", email);
    formData.set("document_id", draft.documentId);
    formData.set("document_source", draft.source);
    formData.set("document_title", draft.label);
    formData.set("provider", emailProvider);

    void (async () => {
      try {
        const response = await fetch("/api/documents/share-email", {
          method: "POST",
          headers: { Authorization: `Bearer ${managerAccessToken}` },
          body: formData,
          signal: AbortSignal.timeout(120_000),
        });
        let result: { status?: string; error?: string };
        try {
          result = await response.json() as { status?: string; error?: string };
        } catch {
          throw new Error(t("Could not confirm the email request. Check before retrying."));
        }
        if (!response.ok) throw new Error(result.error || t("Could not send this email."));
        if (result.status !== "sent") {
          throw new Error(t("Could not confirm the email request. Check before retrying."));
        }
        setShareEmailError("");
        setShareEmailNotice(t("Email sent successfully!"));
      } catch (error: unknown) {
        const requestUnconfirmed = (error instanceof DOMException && error.name === "TimeoutError")
          || error instanceof TypeError;
        const message = requestUnconfirmed
          ? t("Could not confirm the email request. Check before retrying.")
          : error instanceof Error ? error.message : t("Could not send this email.");
        setShareEmailNotice("");
        setShareEmailError(message);
      } finally {
        setSendingDocumentEmail(false);
      }
    })();
  }

  function sendDocumentViaWhatsApp() {
    if (!documentShareDraft) return;
    if (!documentShareDraft.url) {
      setShareWhatsAppError(documentShareDraft.linkError || t("Secure link is still being prepared."));
      return;
    }
    const digits = sharePhone.replace(/\D/g, "");
    const cleanPhone = digits.startsWith("00")
      ? digits.slice(2)
      : digits.startsWith("0") ? `213${digits.slice(1)}` : digits;
    if (!/^\d{8,15}$/.test(cleanPhone)) {
      setSharePhoneError(t("Enter a valid phone number."));
      return;
    }

    setSharePhoneError("");
    setShareWhatsAppError("");
    setShareWhatsAppNotice("");

    const documentDescription = [
      documentShareDraft.label,
      documentShareDraft.fileName,
      `${t("Uploaded by")} ${documentShareDraft.uploadedByName}`,
    ].join(" · ");
    const message = `${t("Hello, please review the document")} "${documentDescription}" ${t("via this secure link:")}\n${documentShareDraft.url}`;
    window.open(`https://wa.me/${cleanPhone}?text=${encodeURIComponent(message)}`, "_blank", "noopener,noreferrer");
  }

  async function copySecureDocumentLink() {
    if (!documentShareDraft?.url) return;
    setShareCopyError("");
    try {
      await navigator.clipboard.writeText(documentShareDraft.url);
      setSecureLinkCopied(true);
      if (copiedLinkTimerRef.current !== null) window.clearTimeout(copiedLinkTimerRef.current);
      copiedLinkTimerRef.current = window.setTimeout(() => {
        setSecureLinkCopied(false);
        copiedLinkTimerRef.current = null;
      }, 2000);
    } catch (error: unknown) {
      setShareCopyError(error instanceof Error
        ? `${t("Could not copy the secure link.")} ${error.message}`
        : t("Could not copy the secure link."));
    }
  }

  async function deleteClient(client: Client) {
    const supabase = getSupabaseClient();
    if (!supabase || !client.id) {
      setDocumentsError(t("Could not delete this client."));
      return;
    }
    setDeletingClient(true);
    setDocumentsError("");
    try {
      const accessToken = await getServerManagedAccessToken(supabase);
      if (!accessToken) throw new Error(t("Sign in again to delete this client."));

      const storagePaths: string[] = [];
      const pageSize = 1000;
      for (let from = 0; ; from += pageSize) {
        const { data: clientDocuments, error: documentQueryError } = await supabase
          .from("client_documents")
          .select("storage_path")
          .eq("client_id", client.id)
          .range(from, from + pageSize - 1);
        if (documentQueryError) throw new Error(documentQueryError.message);
        storagePaths.push(...(clientDocuments ?? []).map((document) => document.storage_path));
        if (!clientDocuments || clientDocuments.length < pageSize) break;
      }
      for (let index = 0; index < storagePaths.length; index += 100) {
        const { error } = await supabase.storage.from("client-documents").remove(storagePaths.slice(index, index + 100));
        if (error) throw new Error(error.message);
      }

      const response = await fetch("/api/clients", {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ id: client.id }),
        signal: AbortSignal.timeout(30_000),
      });
      const result: unknown = await response.json();
      if (!response.ok) {
        throw new Error(getApiErrorMessage(result)
          ?? `Client deletion failed (HTTP ${response.status}).`);
      }

      setClients((current) => current.filter((item) => item.id !== client.id));
      setDocuments((current) => current.filter((document) => document.clientId !== client.id));
      setNotifications((current) => current.filter((notification) => notification.clientId !== client.id));
      setMessages((current) => current.filter((message) => message.clientId !== client.id));
      setConversationSystemEvents((current) => current.filter((event) => event.clientId !== client.id));
      setSelectedDocumentId(null);
      if (documentClientId === client.id) setDocumentClientId(null);
      if (selectedClientId === client.id) setSelectedClientId(null);
      if (selectedMessageClientId === client.id) setSelectedMessageClientId(clients.find((item) => item.id !== client.id)?.id ?? null);
      setClientToDelete(null);
    } catch (error: unknown) {
      setDocumentsError(error instanceof Error ? error.message : t("Could not delete this client."));
    } finally {
      setDeletingClient(false);
    }
  }

  function editClientDetails(client: Client) {
    setEditingClient(client);
    setNewClient(client.name);
    setNewCompany(client.company);
    setNewEmail(client.email);
    const recognizedPhone = recognizePhoneCountry(client.phone, phoneCountry);
    setPhoneCountry(recognizedPhone.country);
    setNewPhone(recognizedPhone.phone);
    setNewService(client.documentSet);
    setShowCustomTypesPicker(client.documentSet === "Other" || customDocumentTypes.some((item) => item.label === client.documentSet));
    setFormError("");
    setClientNotice("");
    setShowRequestForm(true);
  }

  function closeClientForm() {
    setShowRequestForm(false);
    setEditingClient(null);
    setSelectedRequestAccountantId("");
    setExistingClientPickerOpen(false);
    setShowCustomTypesPicker(false);
    setDocumentSetPickerOpen(false);
  }

  async function createRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (savingClient) return;
    let parsedPhone: ReturnType<typeof parsePhoneNumberFromString>;
    if (!editingClient && requestClientMode === "existing") {
      if (!selectedExistingClientId || !newService.trim()) {
        setFormError(t("Choose an existing client and document set."));
        return;
      }
    } else {
      if (!newClient.trim() || !newCompany.trim() || !newEmail.trim() || !newPhone.trim() || !newService.trim()) {
        setFormError(t("Enter the client’s name, company, a valid email, phone, and document set."));
        return;
      }
      parsedPhone = parsePhoneNumberFromString(newPhone, phoneCountry);
      if (!parsedPhone?.isValid()) {
        setFormError(t("Enter a valid phone number for the selected country."));
        return;
      }
    }
    const existingClient = !editingClient && requestClientMode === "existing"
      ? clients.find((client) => client.id === selectedExistingClientId) ?? null
      : null;
    if (!editingClient && requestClientMode === "existing" && !existingClient) {
      setFormError(t("Choose an existing client."));
      return;
    }
    if (!editingClient && requestClientMode === "existing") {
      const supabase = getSupabaseClient();
      if (!supabase || !authUser) {
        setFormError(t("Sign in again to add a client."));
        return;
      }
      setSavingClient(true);
      try {
        const accessToken = await getServerManagedAccessToken(supabase);
        if (!accessToken) throw new Error(t("Sign in again to add a client."));
        const response = await fetch("/api/clients", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
          body: JSON.stringify({
            existing_client_id: selectedExistingClientId,
            document_set: newService,
            ...(selectedRequestAccountantId ? { accountant_id: selectedRequestAccountantId } : {}),
          }),
          signal: AbortSignal.timeout(30_000),
        });
        const result: unknown = await response.json();
        if (!response.ok) throw new Error(getApiErrorMessage(result) ?? t("Could not save the request."));
        setClients((current) => current.map((client) => client.id === selectedExistingClientId
          ? { ...client, documentSet: newService, requests: client.requests + 1 }
          : client));
        setClientNotice(t("Request created."));
      } catch (error: unknown) {
        setFormError(error instanceof Error ? error.message : t("Could not save the request."));
        return;
      } finally {
        setSavingClient(false);
      }
      setNewService("");
      setSelectedRequestAccountantId("");
      setShowRequestForm(false);
      setView("Clients");
      return;
    }
    if (clients.some((client) => client.id !== editingClient?.id && client.email.toLowerCase() === newEmail.trim().toLowerCase())) {
      setFormError(t("A client with this email is already registered."));
      return;
    }
    const clientName = newClient.trim();
    const companyName = newCompany.trim();
    const phoneNumber = parsedPhone?.number;
    if (!phoneNumber) {
      setFormError(t("Enter a valid phone number."));
      return;
    }
    const supabase = getSupabaseClient();
    if (!supabase || !authUser) {
      setFormError(t("Sign in again to add a client."));
      return;
    }

    setSavingClient(true);
    try {
      const accessToken = await getServerManagedAccessToken(supabase);
      if (!accessToken) throw new Error(t("Sign in again to add a client."));

      const saveClient = async (method: "POST" | "PATCH", payload: Record<string, string>) => {
        const response = await fetch("/api/clients", {
          method,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(30_000),
        });
        const result: unknown = await response.json();
        const savedClientId = result && typeof result === "object" && !Array.isArray(result)
          ? (result as Record<string, unknown>).data
          : undefined;
        const savedId = savedClientId && typeof savedClientId === "object" && !Array.isArray(savedClientId)
          ? (savedClientId as Record<string, unknown>).id
          : undefined;
        const normalizedSavedId = typeof savedId === "string" && savedId
          ? savedId
          : typeof savedId === "number" && Number.isSafeInteger(savedId)
            ? String(savedId)
            : null;
        if (!response.ok || !normalizedSavedId) {
          throw new Error(getApiErrorMessage(result)
            ?? `Client save request returned no saved ID (HTTP ${response.status}).`);
        }
        return normalizedSavedId;
      };

      if (editingClient) {
        if (!editingClient.id) {
          throw new Error(t("Could not save the client record."));
        }
        await saveClient("PATCH", {
          id: editingClient.id,
          name: clientName,
          company_name: companyName,
          email: newEmail.trim(),
          phone: phoneNumber,
          document_set: newService,
          ...(selectedRequestAccountantId ? { accountant_id: selectedRequestAccountantId } : {}),
        });
        setClients((current) => current.map((client) => client.id === editingClient.id
          ? {
            ...client,
            name: clientName,
            company: companyName,
            email: newEmail.trim(),
            phone: phoneNumber,
            documentSet: newService,
          }
          : client));
        setClientNotice(t("Client details saved."));
      } else {
        const savedClientId = await saveClient("POST", {
          name: clientName,
          company_name: companyName,
          email: newEmail.trim(),
          phone: phoneNumber,
          document_set: newService,
          ...(selectedRequestAccountantId ? { accountant_id: selectedRequestAccountantId } : {}),
        });
        setClients((current) => [
          {
            id: savedClientId,
            name: clientName,
            company: companyName,
            email: newEmail.trim(),
            phone: phoneNumber,
            documentSet: newService,
            deadlineAt: null,
            deadlineNotificationStatus: null,
            deadlineNotificationError: null,
            requests: 1,
            color: ["teal", "blue", "violet", "amber"][current.length % 4],
          },
          ...current,
        ]);
      }
    } catch (error: unknown) {
      setFormError(error instanceof DOMException && error.name === "TimeoutError"
        ? t("Saving the client timed out. Check the client list before retrying.")
        : error instanceof Error ? error.message : t("Could not save the client record."));
      return;
    } finally {
      setSavingClient(false);
    }
    setNewClient("");
    setNewCompany("");
    setNewEmail("");
    setNewPhone("");
    setPhoneCountry("DZ");
    setNewService("");
    setSelectedRequestAccountantId("");
    setShowCustomTypesPicker(false);
    setDocumentSetPickerOpen(false);
    setFormError("");
    setEditingClient(null);
    setShowRequestForm(false);
    setView("Clients");
  }

  async function sendClientNudge(client: Client) {
    setClientNotice("");
    if (!client.id) {
      setClientNotice(t("This sample client is not connected to notifications. Add a real client record first."));
      return;
    }
    const supabase = getSupabaseClient();
    if (!supabase) {
      setClientNotice(t("Supabase isn’t configured. Add the project URL and publishable key to .env.local, then restart the app."));
      return;
    }

    setSendingNudgeTo(client.email);
    try {
      const { data, error } = await supabase.functions.invoke("send-client-nudge", {
        body: { clientId: client.id },
      });
      if (error) {
        setClientNotice(error.message);
        return;
      }
      if (typeof data?.success !== "boolean" || typeof data?.message !== "string") {
        setClientNotice("The notification service returned an invalid response. Please try again.");
        return;
      }
      setClientNotice(data.message);
      if (data.success) {
        setNudgedClients((current) => new Set(current).add(client.email));
      }
    } catch (error: unknown) {
      setClientNotice(error instanceof Error ? error.message : "Could not send the client reminder.");
    } finally {
      setSendingNudgeTo(null);
    }
  }

  function openDeadlineModal(client: Client) {
    if (!client.id) return;
    setClientNotice("");
    setConfirmingDeadlineRemoval(false);
    const savedDeadlineAt = client.deadlineAt ? Date.parse(client.deadlineAt) : Number.NaN;
    const hasFutureDeadline = Number.isFinite(savedDeadlineAt) && savedDeadlineAt > Date.now();
    const dateTime = hasFutureDeadline
      ? toLocalDateTimeInputValue(new Date(savedDeadlineAt))
      : getNextHourDateTimeInputValue();
    const separator = dateTime.indexOf("T");
    setDeadlineDate(dateTime.slice(0, separator));
    setDeadlineTime(dateTime.slice(separator + 1));
    setDeadlineDraftChanged(Boolean(client.deadlineAt && !hasFutureDeadline));
    setDeadlineClockTime(Date.now());
    setShowDeadlineCountdown(Boolean(client.deadlineAt));
    setDeadlineError("");
    setDeadlineClient(client);
  }

  function closeDeadlineModal() {
    if (savingDeadline) return;
    setConfirmingDeadlineRemoval(false);
    setShowDeadlineCountdown(false);
    setDeadlineDraftChanged(false);
    setDeadlineClient(null);
    setDeadlineError("");
  }

  useEffect(() => {
    if (!deadlineClient) return;
    const timer = window.setInterval(() => setDeadlineClockTime(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [deadlineClient]);

  useEffect(() => {
    if (!confirmingDeadlineRemoval) return;

    deadlineRemovalConfirmRef.current?.focus();
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setConfirmingDeadlineRemoval(false);
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [confirmingDeadlineRemoval]);

  async function persistClientDeadline(deadlineAt: string | null) {
    if (savingDeadline) return;
    if (!deadlineClient?.id) {
      setDeadlineError(t("Could not save this deadline."));
      return;
    }

    const supabase = getSupabaseClient();
    if (!supabase || !authUser) {
      setDeadlineError(t("Sign in again to set a deadline."));
      return;
    }

    setSavingDeadline(true);
    setDeadlineError("");
    try {
      const accessToken = await getServerManagedAccessToken(supabase);
      if (!accessToken) throw new Error(t("Sign in again to set a deadline."));
      const timeZone = getDeviceTimeZone();
      const response = await fetch("/api/client-deadlines", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ clientId: deadlineClient.id, deadlineAt, timeZone }),
        signal: AbortSignal.timeout(30_000),
      });
      const result: unknown = await response.json();
      if (!response.ok) {
        throw new Error(getApiErrorMessage(result) ?? t("Could not save this deadline."));
      }
      if (!isRecord(result) || !isRecord(result.data)
        || (typeof result.data.deadline_at !== "string" && result.data.deadline_at !== null)
        || (typeof result.data.deadline_notification_status !== "string" && result.data.deadline_notification_status !== null)
        || (typeof result.data.deadline_notification_last_error !== "string" && result.data.deadline_notification_last_error !== null)) {
        throw new Error(t("Could not save this deadline."));
      }

      const savedDeadline = result.data.deadline_at;
      const notificationStatus = result.data.deadline_notification_status;
      const notificationError = result.data.deadline_notification_last_error;
      setClients((current) => current.map((client) => client.id === deadlineClient.id
        ? {
          ...client,
          deadlineAt: savedDeadline,
          deadlineNotificationStatus: notificationStatus,
          deadlineNotificationError: notificationError,
        }
        : client));
      const immediatePush = isRecord(result.notification) ? result.notification : null;
      if (!savedDeadline) {
        setClientNotice(t("Deadline removed."));
      } else if (immediatePush?.status === "sent") {
        setClientNotice(t("Deadline set and push notification sent to the client."));
      } else if (immediatePush?.status === "skipped") {
        setClientNotice(t("Deadline set. Saved in-app notice; push delivery will activate once the client enables notifications in the app."));
      } else if (immediatePush?.status === "failed") {
        const detail = typeof immediatePush.error === "string" && immediatePush.error.trim()
          ? ` (${immediatePush.error.trim()})`
          : "";
        setClientNotice(`${t("Deadline set, but push notification delivery failed.")}${detail}`);
      } else {
        setClientNotice(t("Deadline set."));
      }
      setShowDeadlineCountdown(false);
      setDeadlineDraftChanged(false);
      setDeadlineClient(null);
    } catch (error: unknown) {
      setDeadlineError(error instanceof Error
        ? error.message
        : t("Could not save this deadline."));
    } finally {
      setSavingDeadline(false);
    }
  }

  async function saveClientDeadline(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (savingDeadline) return;
    const deadlineTimestamp = getLocalDateTimeInputTimestamp(deadlineDate, deadlineTime);
    if (!Number.isFinite(deadlineTimestamp) || deadlineTimestamp <= Date.now()) {
      setDeadlineError(t("Choose a future date and time for the deadline."));
      return;
    }
    await persistClientDeadline(new Date(deadlineTimestamp).toISOString());
  }

  async function removeClientDeadline() {
    if (!deadlineClient?.deadlineAt || savingDeadline) return;
    setConfirmingDeadlineRemoval(true);
  }

  async function confirmRemoveClientDeadline() {
    if (!deadlineClient?.deadlineAt || savingDeadline) return;
    setConfirmingDeadlineRemoval(false);
    await persistClientDeadline(null);
  }

  // Fetch or generate permanent workspace code for the current manager (never expires, stays identical across sessions)
  const fetchWorkspaceCode = useCallback(async (regenerate = false) => {
    const supabase = getSupabaseClient();
    if (!supabase || !authUser) return;
    setWorkspaceCodeLoading(true);
    setWorkspaceCodeError("");
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) {
        setWorkspaceCodeError("Your session expired. Please sign in again.");
        return;
      }
      const res = await fetch("/api/workspace-code/generate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ regenerate }),
      });
      const data = await res.json();
      if (!res.ok) {
        setWorkspaceCodeError(data.error || "Could not load the access code.");
        return;
      }
      if (data.code) setWorkspaceCode(String(data.code).trim().toUpperCase());
      if (data.qrCode) setQrDataUrl(String(data.qrCode));
      else setQrDataUrl("");
      if (data.workspaceId) setPublicWorkspaceId(data.workspaceId);
    } catch (err) {
      console.error("Failed to fetch workspace code:", err);
      setWorkspaceCodeError("Could not reach the workspace code service.");
    } finally {
      setWorkspaceCodeLoading(false);
    }
  }, [authUser]);

  useEffect(() => {
    if (authUser && !workspaceCode) {
      const timer = window.setTimeout(() => {
        void fetchWorkspaceCode(false);
      }, 0);
      return () => window.clearTimeout(timer);
    }
  }, [authUser, workspaceCode, fetchWorkspaceCode]);

  function renderWorkspaceAccessBody(qrSize: number) {
    if (!workspaceCode) {
      return (
        <>
          <button
            type="button"
            className="primary-button"
            disabled={workspaceCodeLoading}
            onClick={() => void fetchWorkspaceCode(false)}
            style={{ margin: "14px auto" }}
          >
            {workspaceCodeLoading ? t("Generating...") : t("Generate Access Code")}
          </button>
          {workspaceCodeError && (
            <p role="alert" style={{ margin: "8px 0 0", fontSize: "12px", color: "#B91C1C" }}>
              {workspaceCodeError}
            </p>
          )}
        </>
      );
    }

    return (
      <>
        <div style={{ marginBottom: "12px", display: "flex", justifyContent: "center" }}>
          <div style={{ position: "relative", display: "inline-block" }}>
            {qrDataUrl && (
              <Image
                src={qrDataUrl}
                alt={`QR code for ${workspaceCode}`}
                width={qrSize}
                height={qrSize}
                unoptimized
                style={{ borderRadius: "10px", border: "1.5px solid #E5E7EB", padding: "6px", background: "#fff", display: "block" }}
              />
            )}
            <button
              type="button"
              disabled={workspaceCodeLoading}
              onClick={() => {
                setCopiedCode(false);
                void fetchWorkspaceCode(true);
              }}
              title={t("Regenerate")}
              style={{
                position: "absolute",
                top: "10px",
                left: "calc(100% + 10px)",
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                fontSize: "11px",
                fontWeight: 600,
                color: "#FFFFFF",
                background: "#1E6543",
                border: "none",
                borderRadius: "8px",
                padding: "6px 11px",
                cursor: workspaceCodeLoading ? "wait" : "pointer",
                opacity: workspaceCodeLoading ? 0.7 : 1,
                whiteSpace: "nowrap",
              }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                <path d="M3 3v5h5" />
                <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                <path d="M16 16h5v5" />
              </svg>
              <span>{workspaceCodeLoading ? t("Generating...") : t("Regenerate")}</span>
            </button>
          </div>
        </div>

        <div style={{ fontSize: "11px", fontWeight: 700, color: "#475E51", textTransform: "uppercase", letterSpacing: "0.6px", marginBottom: "6px" }}>
          {t("Access Code / Password")}
        </div>

        <div style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "12px",
          background: "#F2F8F4",
          border: "1.5px dashed #1E6543",
          borderRadius: "8px",
          padding: "8px 16px",
        }}>
          <span style={{ fontFamily: "monospace", fontSize: "19px", fontWeight: 700, color: "#163826", letterSpacing: "2px" }}>
            {workspaceCode}
          </span>
          <button
            type="button"
            onClick={() => void copyWorkspaceCode()}
            style={{
              background: copiedCode ? "#15803D" : "#1E6543",
              color: "#fff",
              border: "none",
              borderRadius: "5px",
              padding: "5px 12px",
              cursor: "pointer",
              fontSize: "12px",
              fontWeight: 600,
              transition: "background 0.2s ease",
            }}
          >
            {copiedCode ? `✓ ${t("Copied!")}` : t("Copy")}
          </button>
        </div>

        <div style={{ minHeight: "22px", marginTop: "6px" }}>
          {copiedCode && (
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                fontSize: "11px",
                fontWeight: 600,
                color: "#15803D",
              }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 6 9 17 4 12" />
              </svg>
              {t("Copied successfully!")}
            </span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", flexWrap: "wrap", marginTop: "4px" }}>
          <span style={{ fontSize: "11px", fontWeight: 600, color: "#1E6543", background: "#EAF6F0", padding: "5px 10px", borderRadius: "9999px" }}>
            {t("Permanent · Never expires")}
          </span>
          {qrDataUrl && (
            <a
              download={`CountaDocs-QR-${publicWorkspaceId}-${workspaceCode}.png`}
              href={qrDataUrl}
              style={{ fontSize: "11px", fontWeight: 600, color: "#1E6543", textDecoration: "none", border: "1px solid #C7E5D2", borderRadius: "6px", padding: "5px 10px", background: "#FFFFFF" }}
            >
              {t("Download QR")}
            </a>
          )}
        </div>

        {workspaceCodeError && (
          <p role="alert" style={{ margin: "8px 0 0", fontSize: "12px", color: "#B91C1C" }}>
            {workspaceCodeError}
          </p>
        )}

        <p style={{ fontSize: "11px", color: "#6B7280", margin: "8px 0 0", lineHeight: 1.4 }}>
          {t("Previous codes remain active forever.")}
        </p>
      </>
    );
  }

  async function handleCheckout() {
    if (checkoutBusy) return;

    setCheckoutBusy(true);
    setCheckoutError("");
    try {
      const isInternational = paymentCategory === "international";
      const response = await fetch(isInternational ? "/api/checkout/gammaltech" : "/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(isInternational ? {
          plan: selectedPlan,
          billingCycle,
          currency: displayCurrency === "EUR" ? "EUR" : "USD",
        } : {
          plan: selectedPlan,
          billingCycle,
          locale,
          paymentMethod: nationalCard,
        }),
      });
      const data: { checkoutUrl?: string; checkout_url?: string; url?: string; error?: string; message?: string } =
        await response.json().catch(() => ({}));
      const redirectUrl = data.checkoutUrl ?? data.checkout_url ?? data.url;
      if (response.ok && redirectUrl) {
        setDemoPlanPreview(null);
        window.location.assign(redirectUrl);
        return;
      }
      setCheckoutError(data.error ?? data.message ?? t("Could not start the payment. Please try again."));
    } catch {
      setCheckoutError(t("Network error. Please check your connection and try again."));
    } finally {
      setCheckoutBusy(false);
    }
  }

  const primaryNavItems: { label: View; icon: string }[] = [
    { label: "Dashboard", icon: "dashboard" },
    { label: "Clients", icon: "clients" },
    { label: "Messages", icon: "message" },
    { label: "Documents", icon: "fileStack" },
    { label: "Document Types", icon: "templates" },
  ];

  const publicHeader = (
    <header className="public-header">
      <Link aria-label="CountaDocs home" className="public-brand" href="/" onClick={() => setScreen("landing")}>
        <span className="brand-mark"><Image alt="" height={1315} priority src="/countadocs-mark.png" unoptimized width={1600} /></span>
        <span>Counta<strong>Docs</strong></span>
      </Link>
      <nav className="public-nav" aria-label="Main navigation">
        <span>{t("Documents without the digging")}</span><span>{t("Gentle client follow-ups")}</span><span>{t("A clear picture of every task")}</span>
      </nav>
      <div className="public-actions">
        <label className="language-picker">
          <span className="language-globe"><Icon name="globe" size={16} /></span>
          <select aria-label="Language / Langue / اللغة" onChange={(event) => handleLocaleChange(event.target.value)} value={locale}>
            <option value="en">EN</option><option value="fr">FR</option><option value="ar">عربي</option>
          </select>
        </label>
        <button className="primary-button" onClick={() => setScreen("role-selection")} type="button">{t("Get started")} <Icon name="chevron" size={15} /></button>
      </div>
    </header>
  );

  if (screen === "restoring") {
    return null;
  }

  if (screen === "role-selection") {
    return (
      <div className="auth-shell role-selection-shell" dir={locale === "ar" ? "rtl" : "ltr"} lang={locale}>
        <header className="auth-header">
          <Link className="public-brand" href="/" onClick={() => setScreen("landing")}>
            <span className="brand-mark"><Image alt="" height={1315} priority src="/countadocs-mark.png" unoptimized width={1600} /></span>
            <span>Counta<strong>Docs</strong></span>
          </Link>
          <div className="public-actions">
            <label className="language-picker">
              <span className="language-globe"><Icon name="globe" size={16} /></span>
              <select aria-label="Language / Langue / اللغة" onChange={(event) => handleLocaleChange(event.target.value)} value={locale}>
                <option value="en">EN</option><option value="fr">FR</option><option value="ar">عربي</option>
              </select>
            </label>
            <button className="public-signin" onClick={() => { setAuthIntent("login"); setOtpSent(false); setOtpCode(""); setAuthNotice(""); setScreen("auth"); }} type="button">{t("Sign in")}</button>
          </div>
        </header>
        <main className="role-selection-main">
          <section aria-labelledby="role-selection-title" className="role-selection-card">
            <span className="subscription-eyebrow">{t("GET STARTED")}</span>
            <h1 id="role-selection-title">{t("How will you use CountaDocs?")}</h1>
            <p>{t("Choose your role to continue.")}</p>
            <div className="role-choice-grid">
              <button
                className="role-choice"
                onClick={() => {
                  setAuthRole("manager");
                  setAuthIntent("registration");
                  setOtpSent(false);
                  setOtpCode("");
                  setAuthNotice("");
                  setScreen("plans");
                }}
                type="button"
              >
                <span className="role-choice-icon"><Icon name="dashboard" size={22} /></span>
                <strong>{t("Manager")}</strong>
                <span>{t("Create and manage a workspace. Choose a manager plan to continue.")}</span>
                <span className="role-choice-action">{t("Continue to plans")} <Icon name="chevron" size={15} /></span>
              </button>
              <button
                className="role-choice"
                onClick={() => {
                  setAuthRole("accountant");
                  setAuthIntent("registration");
                  setOtpSent(false);
                  setOtpCode("");
                  setAuthNotice("");
                  setScreen("auth");
                }}
                type="button"
              >
                <span className="role-choice-icon"><Icon name="clients" size={22} /></span>
                <strong>{t("Accountant")}</strong>
                <span>{t("Join a manager workspace. No separate subscription is needed.")}</span>
                <span className="role-choice-action">{t("Continue to sign in")} <Icon name="chevron" size={15} /></span>
              </button>
            </div>
          </section>
        </main>
      </div>
    );
  }

  if (screen === "plans" || screen === "checkout") {
    const isCheckout = screen === "checkout";
    return (
      <div className="public-shell subscription-shell" dir={locale === "ar" ? "rtl" : "ltr"} lang={locale}>
        {publicHeader}
        <main className="subscription-main">
          <nav aria-label={t("Plan & payment")} className="subscription-steps">
            <span className="step-active">{t("Step 1 · Choose a plan")}</span>
            <span className={isCheckout ? "step-active" : ""}>{t("Step 2 · Payment setup")}</span>
            <span>{t("Step 3 · Create account")}</span>
          </nav>
          {!isCheckout ? (
            <>
            {authUser && workspacePlanReady && workspaceTrialExpired && (
              <p className="trial-ended-notice" role="status">
                {t("Your 7-day free trial has ended. Choose a plan to continue.")}
              </p>
            )}
              <div className="subscription-heading">
                <span className="subscription-eyebrow">{t("Plan & payment")}</span>
                <h1>{t("Choose a plan for your practice")}</h1>
                <p>{t("Simple pricing for calmer client work.")}</p>
                <div aria-label={t("Billing period")} className="billing-toggle">
                  <button aria-pressed={billingCycle === "monthly"} className={billingCycle === "monthly" ? "selected" : ""} onClick={() => setBillingCycle("monthly")} type="button">{t("MONTHLY")}</button>
                  <button aria-pressed={billingCycle === "yearly"} className={billingCycle === "yearly" ? "selected" : ""} onClick={() => setBillingCycle("yearly")} type="button">{t("YEARLY")} <span>{t("Save 17%")}</span></button>
                </div>
                <div aria-label={t("Currency")} className="currency-switcher" style={{ marginLeft: "10px" }}>
                  {(["DZD", "USD", "EUR"] as DisplayCurrency[]).map((currency) => (
                    <button
                      aria-pressed={displayCurrency === currency}
                      className={`currency-pill${displayCurrency === currency ? " active" : ""}`}
                      key={currency}
                      onClick={() => setDisplayCurrency(currency)}
                      type="button"
                    >
                      {currency}
                    </button>
                  ))}
                </div>
              </div>
              <div className="plan-grid">
                {subscriptionPlans.map((plan) => {
                  const isPro = plan.id === "pro";
                  return (
                    <article className={`plan-card${isPro ? " plan-card-featured" : ""}`} key={plan.id}>
                      {isPro && <div className="plan-ribbon">{t("Best value")}</div>}
                      <div className="plan-card-title"><div><span className="plan-tier">{t(plan.id === "pro" ? "Pro" : "Starter")}</span><h2>{t(isPro ? "For growing practices" : "For independent practices")}</h2></div>{!isPro && !authUser && <span className="trial-tag">{t("7-day free trial")}</span>}</div>
                      <div className="plan-price"><strong>{formatDisplayPrice(plan.id, billingCycle)}</strong><span>/{t(billingCycle === "monthly" ? "per month" : "per year")}</span></div>
                      {billingCycle === "yearly" && <p className="plan-saving">{t("Save 17%")} · {t("Billed annually")}</p>}
                      <ul className="plan-features">{plan.features.map((feature) => <li key={feature}><Icon name="check" size={16} />{t(feature)}</li>)}</ul>
                      <button
                        className={isPro ? "plan-secondary-cta" : "plan-primary-cta"}
                        onClick={() => {
                          setSelectedPlan(plan.id);
                          if (plan.id === "starter" && !authUser) {
                            setTrialRegistration(true);
                            setAuthRole("manager");
                            setAuthIntent("registration");
                            clearPersistedOtpState();
                            setOtpSent(false);
                            setOtpCode("");
                            setAuthNotice("");
                            setScreen("auth");
                          } else {
                            setTrialRegistration(false);
                            setScreen("checkout");
                          }
                        }}
                        type="button"
                      >
                        {t(isPro ? "Choose Pro" : authUser ? "Choose Starter" : "Start free trial")}
                        <Icon name="chevron" size={15} />
                      </button>
                    </article>
                  );
                })}
              </div>
              <p className="subscription-footnote">{t("Secure payment by Chargily")} · CIB / Edahabia</p>
            </>
          ) : (
            <>
              <div className="subscription-heading checkout-heading">
                <span className="subscription-eyebrow">{t("Payment method")}</span>
                <h1>{t("Confirm & Pay")}</h1>
                <p>{t("Review your plan and proceed to secure payment.")}</p>
                <div aria-label={t("Currency")} className="currency-switcher" style={{ marginTop: "14px" }}>
                  {(["USD", "EUR"] as DisplayCurrency[]).map((currency) => (
                    <button
                      aria-pressed={displayCurrency === currency}
                      className={`currency-pill${displayCurrency === currency ? " active" : ""}`}
                      key={currency}
                      onClick={() => setDisplayCurrency(currency)}
                      type="button"
                    >
                      {currency}
                    </button>
                  ))}
                </div>
              </div>
              <div className="checkout-grid">
                <section className="checkout-card-preview">
                  <div className="checkout-card-heading">
                    <div>
                      <h2>{t("Payment Method")}</h2>
                      <p>{t("Choose how you want to pay")}</p>
                    </div>
                    <Icon name="lock" size={19} />
                  </div>

                  {/* Category Tabs: National vs International */}
                  <div
                    className="payment-category-tabs"
                    role="tablist"
                    style={{
                      display: "flex",
                      background: "#F0F4F1",
                      border: "1px solid #DFE6E0",
                      borderRadius: "8px",
                      padding: "4px",
                      gap: "6px",
                      margin: "16px 0 16px",
                    }}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={paymentCategory === "national"}
                      className={`payment-tab-btn ${paymentCategory === "national" ? "active" : ""}`}
                      style={{
                        flex: 1,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: "8px",
                        height: "40px",
                        fontSize: "13px",
                        fontWeight: 600,
                        color: paymentCategory === "national" ? "#FFFFFF" : "#4B6358",
                        background: paymentCategory === "national" ? "#1E6543" : "transparent",
                        border: "none",
                        borderRadius: "6px",
                        cursor: "pointer",
                        boxShadow: paymentCategory === "national" ? "0 1px 3px rgba(0,0,0,0.12)" : "none",
                        transition: "all 0.15s ease",
                      }}
                      onClick={() => {
                        setPaymentCategory("national");
                        setDisplayCurrency("DZD");
                        setCheckoutError("");
                      }}
                    >
                      <AlgeriaFlag width={20} height={14} />
                      <span>{t("National")}</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={paymentCategory === "international"}
                      className={`payment-tab-btn ${paymentCategory === "international" ? "active" : ""}`}
                      style={{
                        flex: 1,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: "8px",
                        height: "40px",
                        fontSize: "13px",
                        fontWeight: 600,
                        color: paymentCategory === "international" ? "#FFFFFF" : "#4B6358",
                        background: paymentCategory === "international" ? "#1E6543" : "transparent",
                        border: "none",
                        borderRadius: "6px",
                        cursor: "pointer",
                        boxShadow: paymentCategory === "international" ? "0 1px 3px rgba(0,0,0,0.12)" : "none",
                        transition: "all 0.15s ease",
                      }}
                      onClick={() => {
                        setPaymentCategory("international");
                        setDisplayCurrency((current) => current === "EUR" ? "EUR" : "USD");
                        setCheckoutError("");
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center" }}><Icon name="globe" size={16} /></span>
                      <span>{t("International")}</span>
                    </button>
                  </div>

                  {paymentCategory === "national" ? (
                    <>
                      <p style={{ fontSize: "13px", fontWeight: 600, color: "#1C3326", margin: "0 0 10px" }}>
                        {t("Select your Algerian card:")}
                      </p>
                      <div
                        className="payment-methods-grid national-grid"
                        style={{
                          display: "grid",
                          gap: "12px",
                          marginBottom: "16px",
                        }}
                      >
                        <button
                          type="button"
                          className={`payment-method-card ${nationalCard === "edahabia" ? "selected" : ""}`}
                          style={{
                            display: "flex",
                            flexDirection: "column",
                            alignItems: "flex-start",
                            padding: "14px",
                            borderRadius: "10px",
                            border: nationalCard === "edahabia" ? "2px solid #1E6543" : "1.5px solid #E2E8E2",
                            background: nationalCard === "edahabia" ? "#F2F8F4" : "#FFFFFF",
                            cursor: "pointer",
                            textAlign: locale === "ar" ? "right" : "left",
                            width: "100%",
                            boxSizing: "border-box",
                            transition: "all 0.15s ease",
                          }}
                          onClick={() => setNationalCard("edahabia")}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", marginBottom: "10px" }}>
                            <span
                              style={{
                                width: "16px",
                                height: "16px",
                                borderRadius: "50%",
                                border: nationalCard === "edahabia" ? "2px solid #1E6543" : "1.5px solid #CCD5CE",
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              {nationalCard === "edahabia" && (
                                <span style={{ width: "8px", height: "8px", borderRadius: "50%", background: "#1E6543" }} />
                              )}
                            </span>
                            <span
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "4px",
                                padding: "3px 8px",
                                borderRadius: "5px",
                                fontSize: "11px",
                                fontWeight: 800,
                                color: "#165A36",
                                background: "#E3F3EA",
                                border: "1px solid #B8E2C9",
                                letterSpacing: "0.2px",
                              }}
                            >
                              <Icon name="card" size={13} /> EDAHABIA
                            </span>
                          </div>
                          <strong style={{ fontSize: "14px", fontWeight: 700, color: "#163826", margin: "2px 0 0" }}>{t("EDAHABIA")}</strong>
                          <span style={{ fontSize: "12px", color: "#475E51", marginTop: "2px" }}>{t("Edahabia Card")}</span>
                          <small style={{ fontSize: "11px", color: "#7A8F83", marginTop: "3px" }}>{t("Algérie Poste")}</small>
                        </button>

                        <button
                          type="button"
                          className={`payment-method-card ${nationalCard === "cib" ? "selected" : ""}`}
                          style={{
                            display: "flex",
                            flexDirection: "column",
                            alignItems: "flex-start",
                            padding: "14px",
                            borderRadius: "10px",
                            border: nationalCard === "cib" ? "2px solid #1E6543" : "1.5px solid #E2E8E2",
                            background: nationalCard === "cib" ? "#F2F8F4" : "#FFFFFF",
                            cursor: "pointer",
                            textAlign: locale === "ar" ? "right" : "left",
                            width: "100%",
                            boxSizing: "border-box",
                            transition: "all 0.15s ease",
                          }}
                          onClick={() => setNationalCard("cib")}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", marginBottom: "10px" }}>
                            <span
                              style={{
                                width: "16px",
                                height: "16px",
                                borderRadius: "50%",
                                border: nationalCard === "cib" ? "2px solid #1E6543" : "1.5px solid #CCD5CE",
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              {nationalCard === "cib" && (
                                <span style={{ width: "8px", height: "8px", borderRadius: "50%", background: "#1E6543" }} />
                              )}
                            </span>
                            <span
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                padding: "3px 8px",
                                borderRadius: "5px",
                                fontSize: "11px",
                                fontWeight: 850,
                                color: "#185B94",
                                background: "#E8F2FA",
                                border: "1px solid #C4DFF5",
                              }}
                            >
                              CIB
                            </span>
                          </div>
                          <strong style={{ fontSize: "14px", fontWeight: 700, color: "#163826", margin: "2px 0 0" }}>{t("CIB")}</strong>
                          <span style={{ fontSize: "12px", color: "#475E51", marginTop: "2px" }}>{t("CIB Card")}</span>
                          <small style={{ fontSize: "11px", color: "#7A8F83", marginTop: "3px" }}>{t("Algerian Bank Card")}</small>
                        </button>
                      </div>

                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: "10px",
                          padding: "10px 14px",
                          borderRadius: "7px",
                          background: "#E8F4EA",
                          border: "1px solid #A3D4B3",
                          color: "#163F30",
                          fontSize: "12px",
                          lineHeight: 1.5,
                          margin: "14px 0",
                        }}
                        role="note"
                      >
                        <Icon name="lock" size={16} />
                        <span>{t("You will be securely redirected to Chargily Pay to pay with your selected card.")}</span>
                      </div>

                      <ul
                        style={{
                          listStyle: "none",
                          padding: 0,
                          margin: "16px 0 12px",
                          display: "flex",
                          flexDirection: "column",
                          gap: "11px",
                        }}
                      >
                        <li style={{ display: "flex", alignItems: "center", gap: "10px", fontSize: "13px", color: "#2E4639" }}>
                          <span style={{ color: "#1E6543", display: "inline-flex", flexShrink: 0 }}>
                            <Icon name="check" size={16} />
                          </span>
                          <span>{t("Works with any Edahabia or CIB card")}</span>
                        </li>
                        <li style={{ display: "flex", alignItems: "center", gap: "10px", fontSize: "13px", color: "#2E4639" }}>
                          <span style={{ color: "#1E6543", display: "inline-flex", flexShrink: 0 }}>
                            <Icon name="check" size={16} />
                          </span>
                          <span>{t("Protected by Algerian bank SMS OTP verification")}</span>
                        </li>
                        <li style={{ display: "flex", alignItems: "center", gap: "10px", fontSize: "13px", color: "#2E4639" }}>
                          <span style={{ color: "#1E6543", display: "inline-flex", flexShrink: 0 }}>
                            <Icon name="check" size={16} />
                          </span>
                          <span>{t("Your plan activates after Chargily verifies payment.")}</span>
                        </li>
                        <li style={{ display: "flex", alignItems: "center", gap: "10px", fontSize: "13px", color: "#2E4639" }}>
                          <span style={{ color: "#1E6543", display: "inline-flex", flexShrink: 0 }}>
                            <Icon name="check" size={16} />
                          </span>
                          <span>{t(billingCycle === "monthly" ? "One-time payment for 1 month (no automatic recurring charges)" : "One-time payment for 1 year (no automatic recurring charges)")}</span>
                        </li>
                      </ul>
                    </>
                  ) : (
                    <>
                      <div
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: "12px",
                          margin: "0 0 12px",
                        }}
                      >
                        <p style={{ fontSize: "13px", fontWeight: 600, color: "#1C3326", margin: 0 }}>
                          {t("Select your international payment method:")}
                        </p>
                        <div aria-label={t("Currency")} className="currency-switcher" role="group">
                          {(["USD", "EUR"] as DisplayCurrency[]).map((currency) => (
                            <button
                              aria-pressed={displayCurrency === currency}
                              className={`currency-pill${displayCurrency === currency ? " active" : ""}`}
                              key={currency}
                              onClick={() => setDisplayCurrency(currency)}
                              type="button"
                            >
                              {currency}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div
                        className="payment-methods-grid international-grid"
                        style={{
                          display: "grid",
                          gap: "10px",
                          marginBottom: "16px",
                        }}
                      >
                        <button
                          type="button"
                          className={`payment-method-card ${internationalCard === "visa" ? "selected" : ""}`}
                          style={{
                            display: "flex",
                            flexDirection: "column",
                            alignItems: "flex-start",
                            padding: "12px 10px",
                            borderRadius: "10px",
                            border: internationalCard === "visa" ? "2px solid #1E6543" : "1.5px solid #E2E8E2",
                            background: internationalCard === "visa" ? "#F2F8F4" : "#FFFFFF",
                            cursor: "pointer",
                            textAlign: locale === "ar" ? "right" : "left",
                            width: "100%",
                            boxSizing: "border-box",
                            transition: "all 0.15s ease",
                          }}
                          onClick={() => setInternationalCard("visa")}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", marginBottom: "8px" }}>
                            <span
                              style={{
                                width: "16px",
                                height: "16px",
                                borderRadius: "50%",
                                border: internationalCard === "visa" ? "2px solid #1E6543" : "1.5px solid #CCD5CE",
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              {internationalCard === "visa" && <span style={{ width: "8px", height: "8px", borderRadius: "50%", background: "#1E6543" }} />}
                            </span>
                            <span style={{ fontSize: "14px", fontWeight: 900, fontStyle: "italic", color: "#1A1F71" }}>VISA</span>
                          </div>
                          <strong style={{ fontSize: "13px", fontWeight: 700, color: "#163826", margin: "2px 0 0" }}>{t("VISA")}</strong>
                          <span style={{ fontSize: "11px", color: "#475E51", marginTop: "2px" }}>{t("Visa Card")}</span>
                          <small style={{ fontSize: "10px", color: "#7A8F83", marginTop: "3px" }}>{t("Credit or Debit")}</small>
                        </button>

                        <button
                          type="button"
                          className={`payment-method-card ${internationalCard === "mastercard" ? "selected" : ""}`}
                          style={{
                            display: "flex",
                            flexDirection: "column",
                            alignItems: "flex-start",
                            padding: "12px 10px",
                            borderRadius: "10px",
                            border: internationalCard === "mastercard" ? "2px solid #1E6543" : "1.5px solid #E2E8E2",
                            background: internationalCard === "mastercard" ? "#F2F8F4" : "#FFFFFF",
                            cursor: "pointer",
                            textAlign: locale === "ar" ? "right" : "left",
                            width: "100%",
                            boxSizing: "border-box",
                            transition: "all 0.15s ease",
                          }}
                          onClick={() => setInternationalCard("mastercard")}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", marginBottom: "8px" }}>
                            <span
                              style={{
                                width: "16px",
                                height: "16px",
                                borderRadius: "50%",
                                border: internationalCard === "mastercard" ? "2px solid #1E6543" : "1.5px solid #CCD5CE",
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              {internationalCard === "mastercard" && <span style={{ width: "8px", height: "8px", borderRadius: "50%", background: "#1E6543" }} />}
                            </span>
                            <span style={{ display: "inline-flex", alignItems: "center" }}>
                              <span style={{ width: "13px", height: "13px", borderRadius: "50%", background: "#EB001B", display: "inline-block" }} />
                              <span style={{ width: "13px", height: "13px", borderRadius: "50%", background: "#F79E1B", marginLeft: "-5px", display: "inline-block", opacity: 0.95 }} />
                            </span>
                          </div>
                          <strong style={{ fontSize: "13px", fontWeight: 700, color: "#163826", margin: "2px 0 0" }}>{t("MASTERCARD")}</strong>
                          <span style={{ fontSize: "11px", color: "#475E51", marginTop: "2px" }}>{t("Mastercard")}</span>
                          <small style={{ fontSize: "10px", color: "#7A8F83", marginTop: "3px" }}>{t("Credit or Debit")}</small>
                        </button>

                        <button
                          type="button"
                          className={`payment-method-card ${internationalCard === "applepay" ? "selected" : ""}`}
                          style={{
                            display: "flex",
                            flexDirection: "column",
                            alignItems: "flex-start",
                            padding: "12px 10px",
                            borderRadius: "10px",
                            border: internationalCard === "applepay" ? "2px solid #1E6543" : "1.5px solid #E2E8E2",
                            background: internationalCard === "applepay" ? "#F2F8F4" : "#FFFFFF",
                            cursor: "pointer",
                            textAlign: locale === "ar" ? "right" : "left",
                            width: "100%",
                            boxSizing: "border-box",
                            transition: "all 0.15s ease",
                          }}
                          onClick={() => setInternationalCard("applepay")}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", marginBottom: "8px" }}>
                            <span
                              style={{
                                width: "16px",
                                height: "16px",
                                borderRadius: "50%",
                                border: internationalCard === "applepay" ? "2px solid #1E6543" : "1.5px solid #CCD5CE",
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              {internationalCard === "applepay" && <span style={{ width: "8px", height: "8px", borderRadius: "50%", background: "#1E6543" }} />}
                            </span>
                            <span style={{ display: "inline-flex", alignItems: "center", gap: "2px" }}>
                              <svg width="13" height="16" viewBox="0 0 814 1000" fill="#000000" aria-hidden="true" style={{ flexShrink: 0 }}>
                                <path d="M788.1 340.9c-5.8 4.5-108.2 62.2-108.2 190.5 0 148.4 130.3 200.9 134.2 202.2-.6 3.2-20.7 71.9-68.7 141.9-42.8 61.6-87.5 123.1-155.5 123.1s-85.5-39.5-164-39.5c-76 0-103.7 40.8-165.9 40.8s-105.3-57.9-155.3-127.4C46 790.8 0 663.5 0 541.8c0-207.8 134.4-317.9 265.4-317.9 76.4 0 139.9 51 187.9 51 46 0 118.5-54.3 196.4-54.3zm-174.9-209.4c31.1-37.6 53.1-89.9 53.1-142.2 0-7.1-.6-14.3-1.9-20.1-50.6 1.9-110.8 33.7-147.1 75.8-28.5 32.4-55.1 84.7-55.1 139.5 0 7.8 1.3 15.6 1.9 18.1 3.2.6 8.4 1.3 13.6 1.3 45.4 0 102.5-30.4 135.5-72.4z"/>
                              </svg>
                              <span style={{ fontWeight: 700, fontSize: "13px", color: "#000000" }}>Pay</span>
                            </span>
                          </div>
                          <strong style={{ fontSize: "13px", fontWeight: 700, color: "#163826", margin: "2px 0 0" }}>{t("Apple Pay")}</strong>
                          <span style={{ fontSize: "11px", color: "#475E51", marginTop: "2px" }}>{t("Apple Pay")}</span>
                          <small style={{ fontSize: "10px", color: "#7A8F83", marginTop: "3px" }}>{t("Express Checkout")}</small>
                        </button>
                      </div>

                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: "10px",
                          padding: "10px 14px",
                          borderRadius: "7px",
                          background: "#E8F4EA",
                          border: "1px solid #A3D4B3",
                          color: "#163F30",
                          fontSize: "12px",
                          lineHeight: 1.5,
                          margin: "14px 0",
                        }}
                        role="note"
                      >
                        <Icon name="lock" size={16} />
                        <span>{t("Payments processed securely via International Gateway (Gammal Tech).")}</span>
                      </div>

                      <ul
                        style={{
                          listStyle: "none",
                          padding: 0,
                          margin: "16px 0 12px",
                          display: "flex",
                          flexDirection: "column",
                          gap: "11px",
                        }}
                      >
                        <li style={{ display: "flex", alignItems: "center", gap: "10px", fontSize: "13px", color: "#2E4639" }}>
                          <span style={{ color: "#1E6543", display: "inline-flex", flexShrink: 0 }}>
                            <Icon name="check" size={16} />
                          </span>
                          <span>{t("Accepts Visa, Mastercard, and Apple Pay")}</span>
                        </li>
                        <li style={{ display: "flex", alignItems: "center", gap: "10px", fontSize: "13px", color: "#2E4639" }}>
                          <span style={{ color: "#1E6543", display: "inline-flex", flexShrink: 0 }}>
                            <Icon name="check" size={16} />
                          </span>
                          <span>{t("Secure international 3D Secure verification")}</span>
                        </li>
                        <li style={{ display: "flex", alignItems: "center", gap: "10px", fontSize: "13px", color: "#2E4639" }}>
                          <span style={{ color: "#1E6543", display: "inline-flex", flexShrink: 0 }}>
                            <Icon name="check" size={16} />
                          </span>
                          <span>{t("Your plan activates after Gammal Tech verifies the payment.")}</span>
                        </li>
                        <li style={{ display: "flex", alignItems: "center", gap: "10px", fontSize: "13px", color: "#2E4639" }}>
                          <span style={{ color: "#1E6543", display: "inline-flex", flexShrink: 0 }}>
                            <Icon name="check" size={16} />
                          </span>
                          <span>{t(billingCycle === "monthly" ? "One-time payment for 1 month (no automatic recurring charges)" : "One-time payment for 1 year (no automatic recurring charges)")}</span>
                        </li>
                      </ul>
                    </>
                  )}
                </section>

                <aside className="checkout-summary">
                  <h2>{t("Your selection")}</h2>
                  <div className="summary-plan">
                    <span>{t(selectedPlan === "pro" ? "Pro" : "Starter")}</span>
                    <strong>
                      {displayPrice}{" "}
                      <small>/{t(billingCycle === "monthly" ? "per month" : "per year")}</small>
                    </strong>
                  </div>
                  <ul className="summary-features">
                    {activePlan.features.map((feature) => (
                      <li key={feature}><Icon name="check" size={14} />{t(feature)}</li>
                    ))}
                  </ul>
                  <button className="change-plan-button" onClick={() => setScreen("plans")} type="button">
                    {t("Change plan")}
                  </button>
                  {checkoutError && <p className="form-error" role="alert">{checkoutError}</p>}
                  <button
                    className="plan-primary-cta checkout-continue"
                    disabled={checkoutBusy}
                    onClick={() => void handleCheckout()}
                    type="button"
                  >
                    {checkoutBusy ? t("Please wait…") : t("Proceed to payment")}
                    <Icon name="chevron" size={15} />
                  </button>
                  <p className="checkout-no-charge">
                    {paymentCategory === "national"
                      ? t("You will review and authorize the payment on Chargily's secure checkout page.")
                      : t("You will review and authorize the payment on Gammal Tech's secure checkout page.")}
                  </p>
                  <button
                    className="change-plan-button"
                    onClick={handleSkipPayment}
                    type="button"
                  >
                    {t("Skip for now (demo)")}
                  </button>
                </aside>
              </div>
            </>
          )}
          <button className="subscription-back" onClick={() => setScreen(isCheckout ? "plans" : (authUser ? "app" : "landing"))} type="button">← {t(isCheckout ? "Back to plans" : (authUser ? "Back to workspace" : "Back to home"))}</button>
        </main>
      </div>
    );
  }

  if (screen === "landing") {
    return (
      <div className="public-shell" dir={locale === "ar" ? "rtl" : "ltr"} lang={locale}>
        {publicHeader}
        <main>
          <section className="cover-hero">
            <div className="cover-copy">
              <div className="cover-eyebrow"><span /> COUNTADOCS · {t("Simple client accounting")}</div>
              <h1>{t("Your work,")}<br /><span>{t("beautifully in order.")}</span></h1>
              <p className="cover-lede">{t("Collect the papers, receipts, and tax documents your clients need to send—with a clear place for everything.")}</p>
              <div className="cover-buttons">
                <button className="cover-cta" onClick={() => setScreen("role-selection")} type="button">{t("Get started")} <Icon name="chevron" size={17} /></button>
                <span className="cover-note"><Icon name="check" size={15} /> {t("Simple, secure client document collection.")}</span>
              </div>
              <div className="cover-proof"><div className="proof-avatars"><span>AM</span><span>NK</span><span>+4</span></div><span>{t("Built for accountants and their clients")}</span></div>
            </div>
            <div className="cover-art" aria-label={t("Illustration of accounting papers, receipts, and tax documents")} role="img">
              <div className="cover-art-orbit orbit-one" /><div className="cover-art-orbit orbit-two" />
              <div className="floating-tag tax-tag"><span>✓</span> {t("TAX READY")}</div>
              <div className="floating-tag books-tag"><Icon name="file" size={15} /> {t("BOOKKEEPING")}</div>
              <svg className="paper-illustration" viewBox="0 0 590 480" fill="none" xmlns="http://www.w3.org/2000/svg">
                <ellipse cx="304" cy="424" rx="218" ry="24" fill="#163F30" opacity=".11" />
                <rect x="115" y="85" width="265" height="322" rx="20" transform="rotate(-11 115 85)" fill="#D4E6D9" />
                <rect x="136" y="76" width="265" height="322" rx="20" transform="rotate(-5 136 76)" fill="#FBFCF7" stroke="#DFEAE0" strokeWidth="2" />
                <rect x="166" y="108" width="52" height="52" rx="14" fill="#E3F1E7" />
                <path d="M180 134h24m-24 9h18m-18-18h24" stroke="#25865D" strokeWidth="3" strokeLinecap="round" />
                <rect x="237" y="116" width="110" height="10" rx="5" fill="#294638" />
                <rect x="237" y="136" width="83" height="7" rx="3.5" fill="#B3C5B8" />
                <rect x="166" y="183" width="204" height="1.5" fill="#E8EEE7" />
                <rect x="166" y="207" width="101" height="8" rx="4" fill="#D2DDD3" />
                <rect x="166" y="226" width="166" height="7" rx="3.5" fill="#E6ECE5" />
                <rect x="166" y="243" width="147" height="7" rx="3.5" fill="#E6ECE5" />
                <rect x="166" y="278" width="204" height="82" rx="12" fill="#F0F6EF" />
                <rect x="182" y="299" width="65" height="7" rx="3.5" fill="#AFC2B2" />
                <rect x="182" y="317" width="120" height="8" rx="4" fill="#27865E" />
                <rect x="182" y="336" width="90" height="6" rx="3" fill="#CEDBCF" />
                <rect x="283" y="147" width="218" height="270" rx="19" fill="#FFFFFF" stroke="#E5EDE5" strokeWidth="2" />
                <rect x="306" y="171" width="48" height="48" rx="14" fill="#E8F4EA" />
                <path d="M320 184h17v22h-17z" stroke="#217A54" strokeWidth="2.5" strokeLinejoin="round" /><path d="M324 191h9m-9 5h9" stroke="#217A54" strokeWidth="2" strokeLinecap="round" />
                <rect x="367" y="180" width="105" height="9" rx="4.5" fill="#294638" /><rect x="367" y="199" width="75" height="6" rx="3" fill="#B8C8BA" />
                <rect x="306" y="243" width="172" height="1.5" fill="#E9EFE8" />
                <rect x="307" y="263" width="72" height="7" rx="3.5" fill="#AFC0B1" /><rect x="417" y="263" width="55" height="7" rx="3.5" fill="#AFC0B1" />
                <rect x="307" y="283" width="94" height="6" rx="3" fill="#DDE6DE" /><rect x="424" y="283" width="48" height="6" rx="3" fill="#DDE6DE" />
                <rect x="307" y="303" width="78" height="6" rx="3" fill="#DDE6DE" /><rect x="424" y="303" width="48" height="6" rx="3" fill="#DDE6DE" />
                <rect x="307" y="323" width="94" height="6" rx="3" fill="#DDE6DE" /><rect x="424" y="323" width="48" height="6" rx="3" fill="#DDE6DE" />
                <rect x="307" y="350" width="165" height="42" rx="10" fill="#E9F4E9" />
                <path d="m322 369 8 8 15-17" stroke="#24845C" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
                <rect x="352" y="366" width="93" height="7" rx="3.5" fill="#8EB39A" />
                <circle cx="456" cy="121" r="25" fill="#24845C" /><path d="m445 121 7 7 14-15" stroke="white" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
                <path d="M100 383c34 14 56 14 78 3m332-21c-17 16-34 20-54 15" stroke="#7BA489" strokeWidth="3" strokeLinecap="round" opacity=".55" />
              </svg>
              <div className="cover-art-caption"><span className="caption-spark">✳</span><div><strong>{t("Every document, accounted for.")}</strong><span>{t("Tax forms · receipts · statements")}</span></div></div>
            </div>
          </section>
          <section className="cover-features">
            <div className="features-heading"><span>{t("BUILT FOR THE WORK BEHIND THE NUMBERS")}</span><h2>{t("Everything your paperwork needs.")}</h2></div>
            <div className="feature-grid">
              <article className="feature-card"><span className="feature-icon"><Icon name="file" size={20} /></span><h3>{t("Documents without the digging")}</h3><p>{t("Keep tax forms, receipts, and statements together for each client.")}</p></article>
              <article className="feature-card"><span className="feature-icon"><Icon name="nudgeBell" size={20} /></span><h3>{t("Gentle client follow-ups")}</h3><p>{t("See what’s missing and nudge clients when documents are due.")}</p></article>
              <article className="feature-card"><span className="feature-icon"><Icon name="dashboard" size={20} /></span><h3>{t("A clear picture of every task")}</h3><p>{t("Track tax prep, bookkeeping, and payroll requests at a glance.")}</p></article>
            </div>
          </section>
        </main>
        <footer className="public-footer"><Link aria-label="CountaDocs home" className="public-brand" href="/"><span className="brand-mark"><Image alt="" height={1315} priority src="/countadocs-mark.png" unoptimized width={1600} /></span><span>Counta<strong>Docs</strong></span></Link><span>{t("Secure document collection for accounting teams.")}</span><span>© 2026 CountaDocs</span></footer>
      </div>
    );
  }

  if (screen === "auth") {
    return (
      <div className="auth-shell" dir={locale === "ar" ? "rtl" : "ltr"} lang={locale}>
        <header className="auth-header">
          <Link className="public-brand" href="/" onClick={() => setScreen("landing")}><span className="brand-mark"><Image alt="" height={1315} priority src="/countadocs-mark.png" unoptimized width={1600} /></span><span>Counta<strong>Docs</strong></span></Link>
          <div className="public-actions">
            <label className="language-picker"><span className="language-globe"><Icon name="globe" size={16} /></span><select aria-label="Language / Langue / اللغة" onChange={(event) => handleLocaleChange(event.target.value)} value={locale}><option value="en">EN</option><option value="fr">FR</option><option value="ar">عربي</option></select></label>
          </div>
        </header>
        <main className="auth-main auth-main-centered">
          <div className="auth-panel">
            <section className="auth-card">
            <div className="auth-card-heading">
              <div className="auth-heading-title">
                <h2>{t("Access your workspace")}</h2>
                {(authRole === "accountant" || (authIntent === "registration" && !otpSent)) && (
                  <span aria-label={t(authRole === "manager" ? "Manager" : "Accountant")} className="auth-role-badge">
                    <Icon name={authRole === "manager" ? "dashboard" : "clients"} size={13} />
                    {t(authRole === "manager" ? "Manager" : "Accountant")}
                  </span>
                )}
              </div>
              <p>{t(otpSent ? "Enter the 6-digit code sent to your email." : "Enter your email and we’ll send you a 6-digit verification code.")}</p>
            </div>
            <form className="auth-form" onSubmit={submitSupabaseAuth}>
              <label>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", direction: "ltr" }}>
                  <span>{t("Email address")}</span>
                  {otpSent && (
                    <button
                      disabled={authBusy || otpRequestPending}
                      onClick={resetOtpStep}
                      style={{ padding: 0, border: 0, background: "transparent", color: "#2E8B57", cursor: "pointer", fontSize: "9px", fontWeight: 600 }}
                      type="button"
                    >
                      {t("Change email")}
                    </button>
                  )}
                </div>
                <input
                  aria-invalid={authIdentifier.length > 0 && !authEmailValid}
                  autoComplete="email"
                  disabled={otpSent}
                  onChange={(event) => {
                    setAuthIdentifier(event.target.value);
                    setOtpCooldown(0);
                    setAuthNotice("");
                  }}
                  pattern={"[^@ ]+@[^@ ]+\\.[^@ ]{2,}"}
                  placeholder="user@domain.com"
                  required
                  title={t("Enter a valid email address.")}
                  type="email"
                  value={authIdentifier}
                />
                {!otpSent && (
                  <span aria-live="polite" className={`auth-help${authIdentifier.length > 0 && !authEmailValid ? " invalid" : ""}`}>
                    {t("Enter a valid email address.")}
                  </span>
                )}
              </label>

              {otpSent && (
                <label>
                  {t("6-digit verification code")}
                  <input
                    aria-invalid={otpCode.length > 0 && !otpCodeValid}
                    autoComplete="one-time-code"
                    autoFocus
                    inputMode="numeric"
                    maxLength={6}
                    onChange={(event) => {
                      const digits = event.target.value.replace(/\D/g, "").slice(0, 6);
                      setOtpCode(digits);
                      setAuthNotice("");
                    }}
                    pattern="\d{6}"
                    placeholder="000000"
                    required
                    style={{
                      fontFamily: "monospace",
                      fontSize: "18px",
                      fontWeight: 700,
                      letterSpacing: "6px",
                      textAlign: "center",
                    }}
                    type="text"
                    value={otpCode}
                  />
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: "2px" }}>
                    <span className="auth-help">{t("Check your inbox or spam folder. Only the newest code works.")}</span>
                    <button
                      className="auth-forgot"
                      disabled={authBusy || otpRequestPending || otpCooldown > 0}
                      onClick={() => void sendEmailOtpCode()}
                      style={{ marginTop: 0 }}
                      type="button"
                    >
                      {otpCooldown > 0 ? `${t("Resend in")} ${otpCooldown}s` : t("Resend code")}
                    </button>
                  </div>
                </label>
              )}

              {authNotice && (
                <p
                  className={`auth-notice${otpSent && (
                    authNotice === t("A six-digit code has been requested. Check your inbox and spam folder.")
                    || authNotice === t("Existing account found. A sign-in code was sent to your email.")
                  ) ? " success" : ""}`}
                  role="status"
                >
                  {authNotice}
                </p>
              )}
              <button
                className="auth-submit"
                disabled={authBusy || otpRequestPending || !authFormValid || (!otpSent && otpCooldown > 0)}
                type="submit"
              >
                {t(
                  otpSent
                    ? "Verify and continue"
                    : authBusy
                      ? "Please wait…"
                      : otpCooldown > 0
                        ? "Resend in"
                        : "Send 6-digit code"
                )}
                {!otpSent && otpCooldown > 0 ? ` ${otpCooldown}s` : ""}
              </button>
            </form>
            </section>
            {authIntent === "registration" && !otpSent && (
              <button
                className="subscription-back"
                onClick={() => {
                  resetOtpStep();
                  setAuthIntent("registration");
                  setScreen("role-selection");
                }}
                type="button"
              >
                ← {t("Back to role selection")}
              </button>
            )}
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className={`app-shell${sidebarOpen ? "" : " sidebar-collapsed"}`} dir={locale === "ar" ? "rtl" : "ltr"} lang={locale}>
      <aside className={`sidebar${sidebarOpen ? "" : " collapsed"}`}>
        <div className="sidebar-top-row">
          <Link
            className="brand"
            href="/?view=dashboard"
            onClick={() => {
              setView("Dashboard");
              setSearch("");
              setSelectedClientId(null);
              setSelectedMessageClientId(null);
              setDocumentSearch("");
              setDocumentCategory("all");
              setDocumentClientId(null);
              setSelectedDocumentId(null);
              setClientFilter("all");
              window.scrollTo(0, 0);
            }}
          >
            <span className="brand-mark"><Image alt="" height={1315} priority src="/countadocs-mark.png" unoptimized width={1600} /></span>
            <span>Counta<strong>Docs</strong></span>
          </Link>
          <button className="hamburger-button" aria-label="Toggle sidebar" onClick={() => setSidebarOpen((open) => !open)} type="button">
            <svg viewBox="0 0 24 24"><path d="M3 6h18M3 12h18M3 18h18" /></svg>
          </button>
        </div>
        <div className="workspace-label">{t("WORKSPACE")}</div>
        <nav className="side-nav" aria-label={t("Main navigation")}>
          {primaryNavItems.map((item) => (
            <button aria-label={localizedNavItem(item.label)} className={`nav-item${view === item.label ? " active" : ""}`} key={item.label} onClick={() => { setView(item.label); setSearch(""); setSelectedClientId(null); setDocumentClientId(null); setSelectedDocumentId(null); if (item.label === "Messages" && !selectedMessageClientId && clients[0]?.id) openConversation(clients[0].id); }} type="button">
              <Icon name={item.icon} /><span>{localizedNavItem(item.label)}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <nav className="side-nav sidebar-utility" aria-label={t("Secondary navigation")}>
            <button
              aria-label={t("Settings")}
              className={`nav-item${view === "Settings" ? " active" : ""}`}
              onClick={() => setView("Settings")}
              type="button"
            >
              <Icon name="settings" /><span>{t("Settings")}</span>
            </button>
            <a
              aria-label={t("Contact")}
              className="nav-item"
              href="https://www.instagram.com/countadocs.official?bqrl=MWxlMWZmdzhvZWMxaw=="
              rel="noopener noreferrer"
              target="_blank"
            >
              <Icon name="globe" /><span>{t("Contact")}</span>
            </a>
          </nav>
          <div className="plan-card sidebar-plan-card">
            <div className="sidebar-plan-heading">
              <div className="plan-icon"><Icon name="file" size={16} /></div>
              <strong>
                {demoPlanPreview
                  ? t(demoPlanPreview.plan === "pro" ? "Pro Plan" : "Starter Plan")
                  : t(workspacePlan === "pro" ? "Pro Plan" : workspacePlan === "starter" ? "Starter Plan" : "Free Plan")}
              </strong>
            </div>
            {demoPlanPreview?.plan === "starter" && demoPlanPreview.expiresAt && workspaceTrialClock !== null && Number.isFinite(Date.parse(demoPlanPreview.expiresAt)) && (
              <span role="status">
                {t("Demo trial")}: {Math.max(0, Math.ceil((Date.parse(demoPlanPreview.expiresAt) - workspaceTrialClock) / 86_400_000))}{" "}
                {t(Math.ceil((Date.parse(demoPlanPreview.expiresAt) - workspaceTrialClock) / 86_400_000) === 1 ? "day left" : "days left")}
              </span>
            )}
            {!demoPlanPreview && workspacePlanIsTrial && workspacePlanExpiresAt && workspaceTrialClock !== null && Number.isFinite(Date.parse(workspacePlanExpiresAt)) && (
              <span role="status">
                {t("Free trial")}: {Math.max(0, Math.ceil((Date.parse(workspacePlanExpiresAt) - workspaceTrialClock) / 86_400_000))}{" "}
                {t(Math.ceil((Date.parse(workspacePlanExpiresAt) - workspaceTrialClock) / 86_400_000) === 1 ? "day left" : "days left")}
              </span>
            )}
            <button type="button" onClick={() => setScreen("plans")}>{t("Manage plan")} <Icon name="chevron" size={14} /></button>
          </div>
          <div className="sidebar-profile">
            <ProfileAvatar className="avatar-dark" imageUrl={profileImage} key={profileImage} name={profileName} />
            <div className="profile-copy"><strong>{profileName}</strong><span>{profileAccountType}</span></div>
            <button aria-label={t("Open profile settings")} type="button" onClick={() => setView("Settings")}><Icon name="more" /></button>
          </div>
        </div>
      </aside>

      <main className={`main-area${sidebarOpen ? "" : " collapsed"}`}>
        <header className="topbar">
          <div className="breadcrumbs"><span>{t("Workspace")}</span><span style={{ background: "rgba(255,255,255,0.2)", padding: "1px 7px", borderRadius: "4px", fontSize: "11px", fontWeight: 700, letterSpacing: "0.5px" }}>{publicWorkspaceId}</span><Icon name="chevron" size={14} /><strong>{localizedView(view)}</strong></div>
          <div className="topbar-actions">
            <label className="language-picker">
              <span className="language-globe"><Icon name="globe" size={16} /></span>
              <select aria-label="Language / Langue / اللغة" onChange={(event) => handleLocaleChange(event.target.value)} value={locale}>
                <option value="en">EN</option>
                <option value="fr">FR</option>
                <option value="ar">عربي</option>
              </select>
            </label>
            {/* The bell is ALWAYS rendered. Clicking it opens the popover, which shows
                loading / error / list / "You are all caught up!" depending on state.
                A red dot (notification-dot) shows while any notification is unread. */}
            <div className="notification-wrap" ref={notificationRef}>
              <button
                aria-expanded={showNotifications}
                aria-haspopup="true"
                aria-label={unreadCount > 0 ? `${t("Notifications")}: ${unreadCount}` : t("Notifications")}
                className="icon-button notification-button"
                onClick={() => setShowNotifications((open) => !open)}
                type="button"
              >
                <span aria-hidden="true" className="notification-icon">
                  <BellIcon
                    className={`notification-bell${bellAnimationVersion > 0 ? " notification-bell-ring" : ""}`}
                    key={bellAnimationVersion}
                    ringing={unreadCount > 0}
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
                    {displayedNotifications.length > 0 && (
                      <button
                        disabled={unreadCount === 0}
                        onClick={() => markNotificationsAsRead()}
                        type="button"
                      >
                        {t("Mark all as read")}
                      </button>
                    )}
                  </div>
                  {(realtimeError || workspaceRealtimeError) && (
                    <p className="notification-error" role="status">{realtimeError || workspaceRealtimeError}</p>
                  )}
                  {workspaceNotificationError && <p className="notification-error" role="alert">{workspaceNotificationError}</p>}
                  {notificationsLoading ? (
                    <p className="notification-status">{t("Loading notifications…")}</p>
                  ) : notificationError ? (
                    <p className="notification-error" role="alert">{notificationError}</p>
                  ) : displayedNotifications.length > 0 ? (
                    <div className="notification-list">
                      {displayedNotifications.map((notification) => (
                        <button
                          aria-label={`${notification.title}: ${notification.clientName} · ${notification.body}`}
                          className={`notification-item${notification.read ? "" : " unread"}`}
                          key={notification.id}
                          onClick={() => {
                            markNotificationsAsRead(notification.id);
                            if (notification.workspaceNotificationId) {
                              setTeamMessageToFocus(notification.relatedMessageId ?? null);
                              setTeamFileToFocus(notification.relatedFileId ?? null);
                              setView("Manage Accountants");
                            } else {
                              setView("Documents");
                              setDocumentClientId(notification.clientId);
                              setSelectedDocumentId(notification.documentId);
                              setDocumentSearch("");
                              setDocumentCategory("all");
                            }
                            setShowNotifications(false);
                          }}
                          type="button"
                        >
                          <span className="notification-item-copy">
                            <strong>{t(notification.title)}</strong>
                            <span>{notification.documentId ? notification.body : `${notification.clientName} · ${notification.body}`}</span>
                          </span>
                          <time dateTime={notification.createdAt}>{formatRelativeTime(notification.createdAt, locale)}</time>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="notification-empty">
                      <strong>{t("You are all caught up!")}</strong>
                      <span>{t("Workspace uploads will show here.")}</span>
                    </div>
                  )}
                </div>
              )}
            </div>
            <button
              className="connect-clients-button"
              type="button"
              onClick={() => {
                setShowConnectClientsModal(true);
                if (!workspaceCode) void fetchWorkspaceCode();
              }}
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
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#166534" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="3" y="3" width="7" height="7" rx="1" />
                <rect x="14" y="3" width="7" height="7" rx="1" />
                <rect x="3" y="14" width="7" height="7" rx="1" />
                <path d="M14 14h3v3h-3z" />
                <path d="M17 17h4v4h-4z" />
                <path d="M14 20h3" />
                <path d="M20 14v3" />
              </svg>
              <span style={{ width: "1px", height: "16px", background: "#166534", opacity: 0.35 }} />
              <span>{t("Connect Clients")}</span>
            </button>
            <button aria-label={t("Open profile settings")} className="top-profile" onClick={() => setView("Settings")} type="button">
              <ProfileAvatar className="avatar-photo" imageUrl={profileImage} key={profileImage} name={profileName} /><span className="top-profile-name">{profileName}</span><span className="down-chevron">⌄</span>
            </button>
          </div>
        </header>

        <div className="page-content">
          {workspacePlanReady && workspaceTrialExpired && (
            <div className="trial-ended-app-notice" role="status">
              <span>{t("Your 7-day free trial has ended. Choose a plan to continue.")}</span>
              <button onClick={() => setScreen("plans")} type="button">
                {t("Manage plan")} <Icon name="chevron" size={14} />
              </button>
            </div>
          )}
          {view === "Dashboard" && (
            <>
              <div className="page-title-row home-page-title-row">
                <div><div className="date-eyebrow">{t("YOUR ACCOUNTING WORKSPACE")}</div><h1>{t(greeting)}, <span className="greeting-name">{profileName}</span></h1><p className="page-subtitle">{t("Here’s what’s happening with your client documents.")}</p></div>
                <button className="primary-button" onClick={() => { setFormError(""); setRequestClientMode(clients.length > 0 ? "existing" : "new"); setSelectedExistingClientId(clients[0]?.id ?? ""); setShowRequestForm(true); }} type="button"><Icon name="plus" size={17} /> {t("New request")}</button>
              </div>

              <section className="stats-grid" aria-label={t("Workspace overview")}>
                <article className="stat-card"><div className="stat-top"><span>{t("Active requests")}</span><span className="stat-icon teal"><Icon name="file" size={17} /></span></div><strong>{String(realRequests.length).padStart(2, "0")}</strong><div className="stat-foot">{t("Across")} <b>{clients.length} {t(clients.length === 1 ? "client" : "clients")}</b></div></article>
                <article className="stat-card"><div className="stat-top"><span>{t("Documents received")}</span><span className="stat-icon blue"><Icon name="check" size={17} /></span></div><strong>{String(documents.length).padStart(2, "0")}</strong><div className="stat-foot">{documents.length > 0 ? <>{t("From")} <b>{uploadedClientsCount} {t(uploadedClientsCount === 1 ? "client" : "clients")}</b></> : <span>{t("No uploads yet")}</span>}</div></article>
              </section>

              <section className="content-card requests-card">
                <div className="card-heading">
                  <div><h2>{t("Client document requests")}</h2><p>{t("Keep your client work moving forward.")}</p></div>
                  <button className="text-button" onClick={() => { setSearch(""); setView("Clients"); }} type="button">{t("View all")} <Icon name="chevron" size={15} /></button>
                </div>
                <div className="request-list">
                  {filteredRequests.length ? filteredRequests.map((request, index) => (
                    <article className="request-row" key={request.id}>
                      <div className="request-main">
                        <div className="request-identity">
                          <div className={`client-avatar ${index % 4 === 3 ? "avatar-amber" : index % 3 === 2 ? "avatar-violet" : index % 2 === 1 ? "avatar-blue" : "avatar-teal"}`}>{profileInitials(request.client || request.detail || "C")}</div>
                          <div className="request-copy">
                            <h3>{request.client} <span className="request-divider">·</span> <span className="request-project-set">{t(request.service)}</span></h3>
                            {request.detail && <span className="request-detail">{request.detail}</span>}
                          </div>
                        </div>
                        <div className="request-meta">
                          {request.status !== "Awaiting client action" && <div className="request-status"><span className={`status-dot${request.status === "Overdue" ? " overdue" : request.status === "Documents submitted" ? " complete" : request.status === "Nudge sent" ? " reminder" : ""}`} />{t(request.status)}</div>}
                          {request.deadlineAt && <span className="request-deadline">{t("Due")}: {formatDateTime24(request.deadlineAt, locale)}</span>}
                          {request.deadlineNotificationError && <span className="deadline-delivery-error">{t("The deadline notification could not be sent.")}</span>}
                        </div>
                      </div>
                      <div className="request-progress"><div className="progress-label"><span>{request.progress}% {t("complete")}</span><button aria-label={`${t("More options for")} ${request.client}`} className="row-more" onClick={() => { setView("Clients"); setSelectedClientId(request.clientId); }} type="button"><Icon name="more" size={17} /></button></div><ProgressBar label={`${request.progress}% ${t("complete")}`} value={request.progress} /></div>
                      <button aria-label={`${t("Open")} ${request.client} ${t("request")}`} className="row-chevron" onClick={() => { setView("Clients"); setSearch(request.client); }} type="button"><Icon name="chevron" size={19} /></button>
                    </article>
                  )) : <div className="empty-state">{search.trim() ? `${t("No requests match")} “${search}”.` : t("No active client requests yet.")}</div>}
                </div>
              </section>

              <div className="bottom-grid">
                <section className="content-card activity-card"><div className="card-heading"><div><h2>{t("Recent activity")}</h2><p>{t("The latest updates from your workspace.")}</p></div><button className="icon-button subtle-icon" aria-label={t("More activity options")} onClick={() => setView("Documents")} type="button"><Icon name="more" /></button></div>
                  <div className="activity-list">
                    {realUploads.length > 0 ? realUploads.slice(0, 4).map((upload) => (
                      <div className="activity-item" key={upload.id}>
                        <span className="activity-symbol activity-upload"><Icon name="upload" size={15} /></span>
                        <div>
                          <p>
                            {upload.uploadedByName
                              ? <><strong>{upload.uploadedByName}</strong> {t("uploaded")} {upload.file}{upload.clientId ? ` · ${upload.client}` : ""}</>
                              : <><strong>{upload.client}</strong> {t("uploaded")} {upload.file}</>}
                          </p>
                          <span>{formatRelativeTime(upload.createdAt, locale)}</span>
                        </div>
                      </div>
                    )) : (
                      <div className="empty-state" style={{ padding: "18px 8px" }}>
                        {t("Workspace uploads will show here.")}
                      </div>
                    )}
                  </div>
                </section>
              </div>
            </>
          )}

          {view === "Messages" && (
            <>
              <div className="page-title-row messages-page-title-row">
                <div>
                  <div className="date-eyebrow">{t("YOUR WORKSPACE")}</div>
                  <h1>{t("Messages")}</h1>
                  <p className="page-subtitle">{t("Keep client conversations and document coordination together.")}</p>
                </div>
              </div>
              {messagesError && (
                <div className="messages-error" role="alert">
                  <span>{messagesError}</span>
                  {!clientsLoading || clientsLoadFailed ? (
                    <button
                      onClick={() => {
                        setMessagesError("");
                        setClientsLoadFailed(false);
                        setWorkspaceLoadAttempt((attempt) => attempt + 1);
                      }}
                      type="button"
                    >
                      {t("Retry")}
                    </button>
                  ) : null}
                </div>
              )}
              {messageSchemaNotice && (
                <p className="message-schema-notice" role="status">{t(messageSchemaNotice)}</p>
              )}
              {deadlineSchemaMissing && (
                <p className="message-schema-notice" role="status">
                  {t("Clients are available; deadlines require Supabase migration 20261208000000_client_submission_deadlines.sql.")}
                </p>
              )}
              <section aria-label={t("Client conversations")} className="messages-workspace">
                <aside className="messages-sidebar">
                  <div className="messages-sidebar-heading">
                    <h2>{t("Client conversations")}</h2>
                    <span>{clients.length}</span>
                  </div>
                  <label className="messages-search">
                    <Icon name="search" size={16} />
                    <input
                      aria-label={t("Search conversations...")}
                      onChange={(event) => setMessageSearch(event.target.value)}
                      placeholder={t("Search conversations...")}
                      type="search"
                      value={messageSearch}
                    />
                  </label>
                  <div className="messages-conversation-list">
                    {clientsLoading && !clientsLoadFailed && clients.length === 0 ? (
                      <div aria-label={t("Loading conversations…")} className="messages-list-skeleton" role="status">
                        {Array.from({ length: 4 }, (_, index) => (
                          <div className="messages-skeleton-row" key={`conversation-skeleton-${index}`}>
                            <span className="messages-skeleton-avatar" />
                            <span className="messages-skeleton-copy"><i /><i /></span>
                          </div>
                        ))}
                      </div>
                    ) : clientsLoadFailed ? (
                      <p className="messages-list-empty">{t("Could not load client conversations.")}</p>
                    ) : filteredMessageClients.map((client) => {
                      if (!client.id) return null;
                      const lastMessage = latestMessageByClient.get(client.id);
                      const unread = unreadMessagesByClient.get(client.id) ?? 0;
                      return (
                        <button
                          aria-current={selectedMessageClientId === client.id ? "true" : undefined}
                          className={`messages-conversation${selectedMessageClientId === client.id ? " selected" : ""}`}
                          key={client.id}
                          onClick={() => openConversation(client.id!)}
                          type="button"
                        >
                          <span className={`messages-avatar avatar-${client.color}`}>{profileInitials(client.name)}</span>
                          <span className="messages-conversation-copy">
                            <span className="messages-conversation-title">
                              <strong>{client.name}</strong>
                              {lastMessage && <time dateTime={lastMessage.createdAt}>{formatRelativeTime(lastMessage.createdAt, locale)}</time>}
                            </span>
                            <span className="messages-conversation-preview">{lastMessage?.body ?? t("No messages yet. Send the first message.")}</span>
                          </span>
                          {unread > 0 && (
                            <span aria-label={`${unread} unread`} className="messages-unread-count">
                              {unread > 99 ? "99+" : unread}
                            </span>
                          )}
                        </button>
                      );
                    })}
                    {filteredMessageClients.length === 0 && (
                      <p className="messages-list-empty">{clients.length ? t("No conversations match your search.") : t("No clients yet.")}</p>
                    )}
                  </div>
                </aside>
                <section aria-label={selectedMessageClient?.name ?? t("Select a conversation")} className="messages-chat">
                  {selectedMessageClient ? (
                    <>
                      <header className="messages-chat-header">
                        <span className={`messages-avatar avatar-${selectedMessageClient.color}`}>{profileInitials(selectedMessageClient.name)}</span>
                        <div><strong>{selectedMessageClient.name}</strong><span>{selectedMessageClient.company}</span></div>
                      </header>
                      {pinnedMessageForSelectedClient && !messagesLoading && (
                        <button
                          aria-label={`${pinnedMessagesForSelectedClient.length > 1 ? t("Next pinned message") : t("Jump to pinned message")}: ${pinnedMessageForSelectedClient.body}`}
                          className="messages-pinned-banner"
                          onClick={advancePinnedMessage}
                          title={pinnedMessageForSelectedClient.body}
                          type="button"
                        >
                          {pinnedMessagesForSelectedClient.length > 1 && (
                            <span aria-hidden="true" className="messages-pinned-indicator">
                              {pinnedMessagesForSelectedClient.slice(0, 3).map((pinnedItem, index) => (
                                <i
                                  className={`available${index === activePinnedMessageIndex ? " current" : ""}`}
                                  key={pinnedItem.id}
                                />
                              ))}
                            </span>
                          )}
                          <span aria-hidden="true" className="messages-pinned-pin">
                            <Icon name="pin" size={18} />
                          </span>
                          <span className="messages-pinned-preview-text">{pinnedMessageForSelectedClient.body}</span>
                          <span aria-hidden="true" className="messages-pinned-arrow">
                            <Icon name="chevronDown" size={16} />
                          </span>
                        </button>
                      )}
                      <div aria-live="polite" className="messages-chat-history" ref={messagesChatHistoryRef}>
                        {messagesLoading && conversationTimeline.length === 0 ? (
                          <p className="messages-chat-empty">{t("Loading messages…")}</p>
                        ) : conversationTimeline.length ? conversationTimeline.map((entry) => {
                          if (entry.kind === "system-event") {
                            const event = entry.event;
                            const isOwnEvent = event.actorId === authUser?.id;
                            const eventText = isOwnEvent
                              ? t("You pinned a message.")
                              : `${event.actorName || (event.actorRole === "client" ? selectedMessageClient.name : t("A participant"))} ${t("pinned a message.")}`;
                            return (
                              <div
                                aria-label={eventText}
                                className="conversation-system-event"
                                id={`conversation-event-${event.id}`}
                                key={`system-event-${event.id}`}
                                role="note"
                                title={new Intl.DateTimeFormat(locale === "fr" ? "fr-DZ" : locale === "ar" ? "ar-DZ" : "en", { dateStyle: "medium", timeStyle: "short", hourCycle: "h23" }).format(new Date(event.createdAt))}
                              >
                                {eventText}
                              </div>
                            );
                          }
                          const message = entry.message;
                          const isManagerMessage = message.senderRole === "manager";
                          const canManageMessage = isManagerMessage && message.senderId === authUser?.id;
                          const replyTarget = messages.find((candidate) => candidate.id === message.replyToMessageId);
                          const messageDateLabel = new Intl.DateTimeFormat(locale === "fr" ? "fr-DZ" : locale === "ar" ? "ar-DZ" : "en", { dateStyle: "medium" }).format(new Date(message.createdAt));
                          const messageTimeLabel = new Intl.DateTimeFormat(locale === "fr" ? "fr-DZ" : locale === "ar" ? "ar-DZ" : "en", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(message.createdAt));
                          const messageReadAt = isManagerMessage ? message.clientReadAt : message.managerReadAt;
                          const isEditingMessage = editingMessageId === message.id;
                          return (
                            <article className={`message-row group${isManagerMessage ? " sent" : " received"}${message.pinnedAt ? " pinned" : ""}${highlightedPinnedMessageId === message.id ? " message-pin-highlighted" : ""}${isEditingMessage ? " message-editing" : ""}`} id={`message-${message.id}`} key={message.id}>
                              <div className={`message-bubble-wrap${isManagerMessage ? " sent" : ""}${openMessageActionsId === message.id ? " menu-open" : ""}`} data-message-action-container={message.id}>
                                {message.pinnedAt && <span className="shared-message-pinned-label">{t("Pinned")}</span>}
                                <div
                                  className={`message-bubble${isManagerMessage ? " sent" : " received"}${message.pinnedAt ? " pinned" : ""}${touchRevealedMessageActionsId === message.id || openMessageActionsId === message.id ? " actions-visible" : ""}`}
                                  onPointerDown={(event) => {
                                    if (event.pointerType === "mouse") return;
                                    setTouchRevealedMessageActionsId(message.id);
                                    if (messageActionsRevealTimeoutRef.current !== null) {
                                      window.clearTimeout(messageActionsRevealTimeoutRef.current);
                                    }
                                    messageActionsRevealTimeoutRef.current = window.setTimeout(() => {
                                      setTouchRevealedMessageActionsId((current) => current === message.id ? null : current);
                                      messageActionsRevealTimeoutRef.current = null;
                                    }, 2400);
                                  }}
                                >
                                  {!isEditingMessage && (
                                    <button
                                      aria-expanded={openMessageActionsId === message.id}
                                      aria-haspopup="menu"
                                      aria-label={t("Message actions")}
                                      className="message-actions-trigger"
                                      ref={(element) => {
                                        if (element) messageActionTriggerRefs.current.set(message.id, element);
                                        else messageActionTriggerRefs.current.delete(message.id);
                                      }}
                                      onClick={() => {
                                        setConfirmingDeleteMessageId(null);
                                        setMessageInfoId(null);
                                        setForwardingMessageId(null);
                                        setMessageActionsMenuPosition(null);
                                        setOpenMessageActionsId((current) => current === message.id ? null : message.id);
                                      }}
                                      type="button"
                                    >
                                      <Icon name="chevronDown" size={18} />
                                    </button>
                                  )}
                                  <div className="message-bubble-content">
                                    {message.replyToMessageId && (
                                      <div className="message-reply-quote">
                                        <strong>{t("Reply")}</strong>
                                        <span>{replyTarget?.body ?? t("Original message unavailable")}</span>
                                      </div>
                                    )}
                                    {message.forwardedFromMessageId && <span className="message-forwarded-label"><Icon name="forward" size={12} />{t("Forwarded message")}</span>}
                                    <div className="message-bubble-text">
                                      <p>{message.body}</p>
                                      <span className="message-bubble-footer">
                                        {message.pinnedAt && (
                                          <span aria-hidden="true" className="message-pinned-indicator">
                                            <Icon name="pin" size={11} />
                                          </span>
                                        )}
                                        <time dateTime={message.createdAt}>{messageTimeLabel}</time>
                                        {editedMessageIds.has(message.id) && <span className="message-edited-label">{t("(edited)")}</span>}
                                        <span aria-hidden="true" className={`message-read-receipt${messageReadAt ? " read" : ""}`}>
                                          <svg aria-hidden="true" fill="none" height={11} viewBox="0 0 16 11" width={16}>
                                            <path d="M1.5 6.2 4.3 9 10.2 2" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" />
                                            <path d="M6.2 7.5 7.8 9 14.5 2" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" />
                                          </svg>
                                        </span>
                                      </span>
                                    </div>
                                  </div>
                                </div>
                                {openMessageActionsId === message.id && editingMessageId !== message.id && typeof document !== "undefined" && createPortal(
                                  <div
                                    aria-label={t("Message actions")}
                                    className="message-actions-menu"
                                    ref={messageActionsMenuRef}
                                    role="menu"
                                    style={{
                                      top: messageActionsMenuPosition?.top ?? 0,
                                      left: messageActionsMenuPosition?.left ?? 0,
                                      visibility: messageActionsMenuPosition ? "visible" : "hidden",
                                    }}
                                  >
                                    <button onClick={() => setMessageInfoId((current) => current === message.id ? null : message.id)} role="menuitem" type="button">
                                      <Icon name="info" size={15} />{t("Message info")}
                                    </button>
                                    {messageInfoId === message.id && (
                                      <div className="message-info-details">
                                        <div className="message-info-datetime">
                                          <time className="message-info-date" dateTime={message.createdAt}>{messageDateLabel}</time>
                                          <time className="message-info-time" dateTime={message.createdAt}>{messageTimeLabel}</time>
                                        </div>
                                        <div className={`message-info-status${messageReadAt ? " read" : ""}`}>
                                          <span aria-hidden="true" className={`message-read-receipt${messageReadAt ? " read" : ""}`}>
                                            <svg aria-hidden="true" fill="none" height={11} viewBox="0 0 16 11" width={16}>
                                              <path d="M1.5 6.2 4.3 9 10.2 2" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" />
                                              <path d="M6.2 7.5 7.8 9 14.5 2" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" />
                                            </svg>
                                          </span>
                                          <span>{t(messageReadAt ? "Read" : "Not read yet")}</span>
                                        </div>
                                      </div>
                                    )}
                                    {interactiveMessageSchemaAvailable && (
                                      <button
                                        onClick={() => {
                                          setReplyingToMessageId(message.id);
                                          setOpenMessageActionsId(null);
                                          setMessageInfoId(null);
                                        }}
                                        role="menuitem"
                                        type="button"
                                      >
                                        <Icon name="reply" size={15} />{t("Reply")}
                                      </button>
                                    )}
                                    {canManageMessage && (
                                      <button className="message-action-edit" onClick={() => editMessage(message)} role="menuitem" type="button">
                                        <Icon name="pencil" size={15} />{t("Edit")}
                                      </button>
                                    )}
                                    {interactiveMessageSchemaAvailable && (
                                      <button
                                        onClick={() => {
                                          setMessageInfoId(null);
                                          setForwardingMessageId((current) => current === message.id ? null : message.id);
                                        }}
                                        role="menuitem"
                                        type="button"
                                      >
                                        <Icon name="forward" size={15} />{t("Forward")}
                                      </button>
                                    )}
                                    {interactiveMessageSchemaAvailable && forwardingMessageId === message.id && (
                                      <div className="message-forward-picker">
                                        <strong>{t("Forward to")}</strong>
                                        {clients.filter((client): client is Client & { id: string } => client.id !== null).map((client) => (
                                          <button
                                            disabled={forwardingToClientId !== null}
                                            key={client.id}
                                            onClick={() => void forwardMessageToClient(message, client)}
                                            role="menuitem"
                                            type="button"
                                          >
                                            <span className={`messages-avatar avatar-${client.color}`}>{profileInitials(client.name)}</span>
                                            <span>{forwardingToClientId === client.id ? t("Please wait…") : client.name}</span>
                                          </button>
                                        ))}
                                      </div>
                                    )}
                                    <button onClick={() => void copyMessage(message)} role="menuitem" type="button">
                                      <Icon name="copy" size={15} />{t("Copy")}
                                    </button>
                                    <button disabled={pinningMessageId === message.id} onClick={() => void toggleMessagePin(message)} role="menuitem" type="button">
                                      <Icon name="pin" size={15} />{t(message.pinnedAt ? "Unpin" : "Pin")}
                                    </button>
                                    {canManageMessage && (
                                      confirmingDeleteMessageId === message.id ? (
                                        <div className="message-delete-confirm">
                                          <span>{t("Confirm delete?")}</span>
                                          <button
                                            className="message-action-delete"
                                            disabled={deletingMessageId === message.id}
                                            onClick={() => void deleteMessage(message)}
                                            role="menuitem"
                                            type="button"
                                          >
                                            <Icon name="trash" size={14} />{deletingMessageId === message.id ? t("Deleting…") : t("Delete")}
                                          </button>
                                          <button
                                            disabled={deletingMessageId === message.id}
                                            onClick={() => setConfirmingDeleteMessageId(null)}
                                            role="menuitem"
                                            type="button"
                                          >
                                            {t("Cancel")}
                                          </button>
                                        </div>
                                      ) : (
                                        <button className="message-action-delete" onClick={() => setConfirmingDeleteMessageId(message.id)} role="menuitem" type="button">
                                          <Icon name="trash" size={15} />{t("Delete")}
                                        </button>
                                      )
                                    )}
                                  </div>,
                                  document.body,
                                )}
                              </div>
                            </article>
                          );
                        }) : (
                          <div className="messages-chat-empty">
                            <span className="messages-empty-icon"><Icon name="message" size={23} /></span>
                            <strong>{t("No messages yet. Send the first message.")}</strong>
                          </div>
                        )}
                      </div>
                      {replyingToMessage && (
                        <div className="message-reply-preview">
                          <span><strong>{t("Replying to")}</strong><span>{replyingToMessage.body}</span></span>
                          <button aria-label={t("Close")} onClick={() => setReplyingToMessageId(null)} type="button"><Icon name="close" size={15} /></button>
                        </div>
                      )}
                      {messageBeingEdited && (
                        <div className="message-editing-bar" role="status">
                          <Icon name="pencil" size={15} />
                          <strong>{t("Editing message")}</strong>
                          <span>{messageBeingEdited.body}</span>
                          <button aria-label={t("Cancel editing")} onClick={cancelMessageEdit} type="button">
                            <Icon name="close" size={15} />
                          </button>
                        </div>
                      )}
                      <form className="messages-composer" onSubmit={sendMessage}>
                        <textarea
                          aria-label={t(editingMessageId ? "Edit message" : "Write a message...")}
                          disabled={clientsLoading || !selectedMessageClient?.id}
                          maxLength={4000}
                          ref={messageComposerRef}
                          onChange={(event) => {
                            setMessageDraft(event.target.value);
                            setMessagesError("");
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "Escape" && editingMessageId) {
                              event.preventDefault();
                              cancelMessageEdit();
                              return;
                            }
                            if (event.key === "Enter" && !event.shiftKey) {
                              event.preventDefault();
                              event.currentTarget.form?.requestSubmit();
                            }
                          }}
                          placeholder={t(editingMessageId ? "Edit message" : "Write a message...")}
                          rows={1}
                          value={messageDraft}
                        />
                        <button disabled={clientsLoading || !selectedMessageClient?.id || (editingMessageId ? savingMessageEdit : sendingMessage) || !messageDraft.trim()} type="submit">
                          {editingMessageId
                            ? savingMessageEdit ? t("Saving…") : t("Save")
                            : sendingMessage ? t("Please wait…") : <>{t("Send")} <Icon name="chevron" size={15} /></>}
                        </button>
                      </form>
                    </>
                  ) : (
                    <div className="messages-no-selection">
                      <span className="messages-empty-icon"><Icon name="message" size={23} /></span>
                      <strong>{t("Select a conversation")}</strong>
                    </div>
                  )}
                </section>
              </section>
              {messagesToast && <div className="messages-toast" role="status">{messagesToast}</div>}
            </>
          )}

          {view === "Documents" && (
            <>
              <div className="page-title-row documents-title-row">
                <div>
                  <div className="date-eyebrow">{t("YOUR WORKSPACE")}</div>
                  <h1>{t("Documents")}</h1>
                  <p className="page-subtitle">{t("Browse and manage files shared by your clients.")}</p>
                </div>
                <button className="primary-button" onClick={() => setView("Document Types")} type="button">
                  <Icon name="templates" size={16} /> {t("Document Types")} <Icon name="chevron" size={15} />
                </button>
              </div>
              {(documentsError || documentNotice) && (
                <p className={`document-notice${documentsError ? " error" : ""}`} role={documentsError ? "alert" : "status"}>
                  {documentsError || documentNotice}
                </p>
              )}
              <section className="content-card documents-library">
                <div className="documents-toolbar">
                  <label className="documents-search">
                    <Icon name="search" size={17} />
                    <input
                      aria-label={t("Search")}
                      onChange={(event) => setDocumentSearch(event.target.value)}
                      placeholder={t("Search documents...")}
                      type="search"
                      value={documentSearch}
                    />
                  </label>
                  <div aria-label={t("Filter documents by client")} className="document-client-filters">
                    <button
                      aria-pressed={documentClientId === null}
                      className={`document-client-filter${documentClientId === null ? " selected" : ""}`}
                      onClick={() => setDocumentClientId(null)}
                      type="button"
                    >
                      <span className="document-client-avatar all-clients-avatar"><Icon name="clients" size={15} /></span>
                      {t("All Clients")}
                    </button>
                    {clients.filter((client): client is Client & { id: string } => client.id !== null).map((client) => (
                      <button
                        aria-pressed={documentClientId === client.id}
                        className={`document-client-filter${documentClientId === client.id ? " selected" : ""}`}
                        key={client.id}
                        onClick={() => setDocumentClientId(client.id)}
                        type="button"
                      >
                        <span className={`document-client-avatar avatar-${client.color}`}>{profileInitials(client.name)}</span>
                        {client.name}
                        <span className="document-client-count">{documentCountsByClient.get(client.id) ?? 0}</span>
                      </button>
                    ))}
                  </div>
                  <div aria-label={t("Filter documents by category")} className="document-category-filters">
                    <button
                      aria-pressed={documentCategory === "all"}
                      className={`document-category-filter${documentCategory === "all" ? " selected" : ""}`}
                      onClick={() => setDocumentCategory("all")}
                      type="button"
                    >
                      {t("All")}
                    </button>
                    {Array.from(documentCategoryOptions.values()).map((option) => (
                      <button
                        aria-pressed={documentCategory === option.value}
                        className={`document-category-filter${documentCategory === option.value ? " selected" : ""}`}
                        key={option.value}
                        onClick={() => setDocumentCategory(option.value)}
                        type="button"
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="documents-grid">
                  {filteredDocuments.map((document) => {
                    const client = clients.find((item) => item.id === document.clientId);
                    const fileType = documentFileType(document.fileName, document.mimeType);
                    return (
                      <article
                        className={`document-card${selectedDocumentId === document.id ? " selected" : ""}`}
                        key={document.id}
                      >
                        <div className={`document-preview document-preview-${fileType.toLowerCase()}`}>
                          <span className="document-preview-icon"><Icon name="fileStack" size={35} /></span>
                          <span className="document-type-badge">{fileType}</span>
                        </div>
                        <div className="document-card-copy">
                          <span className="document-category-label">{documentCategoryLabel(document.category)}</span>
                          <h2 title={document.fileName}>{document.fileName}</h2>
                          {client && <span className="document-client-name">{client.name}{client.company ? ` · ${client.company}` : ""}</span>}
                          {document.uploadedByName && <span className="document-client-name">{t("Uploaded by")} {document.uploadedByName}</span>}
                          <div className="document-card-meta">
                            <time dateTime={document.createdAt}>{new Intl.DateTimeFormat(locale === "fr" ? "fr-DZ" : locale === "ar" ? "ar-DZ" : "en", { dateStyle: "medium" }).format(new Date(document.createdAt))}</time>
                            <span>{formatFileSize(document.sizeBytes)}</span>
                          </div>
                          <button
                            className="document-share-button"
                            onClick={() => void shareDocument(document)}
                            type="button"
                          >
                            <Icon name="share" size={15} /> {t("Share")}
                          </button>
                        </div>
                      </article>
                    );
                  })}
                  {!documentsLoading && !documentsError && filteredDocuments.length === 0 && (
                    <div className="documents-empty">
                      <span className="documents-empty-icon"><Icon name="fileStack" size={26} /></span>
                      <strong>{t("No documents found")}</strong>
                      <span>{t("Files submitted to your workspace will appear here.")}</span>
                    </div>
                  )}
                  {documentsLoading && documents.length === 0 && <p className="notification-status">{t("Loading documents…")}</p>}
                  {documentsError && <p className="notification-error" role="alert">{documentsError}</p>}
                </div>
              </section>
              {documentShareDraft && (
                <div className="modal-backdrop document-share-backdrop">
                  <section
                    aria-labelledby="document-share-title"
                    aria-modal="true"
                    className="request-modal document-share-modal"
                    role="dialog"
                    style={{ maxHeight: "none", overflow: "visible" }}
                  >
                    <div className="document-share-modal-header">
                      <div>
                        <h2 id="document-share-title">
                          {t("Share Document")}
                          <svg aria-hidden="true" className="document-share-title-lock" fill="none" height="17" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="17">
                            <rect height="11" rx="2" width="16" x="4" y="10" />
                            <path d="M8 10V7a4 4 0 0 1 8 0v3" />
                          </svg>
                        </h2>
                        <p>{documentShareMessage}</p>
                      </div>
                      <button
                        aria-label={t("Close dialog")}
                        className="icon-button"
                        onClick={closeDocumentShareDialog}
                        type="button"
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                    <div className="document-share-security">
                      <svg aria-hidden="true" fill="none" height="18" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="18">
                        <rect height="11" rx="2" width="16" x="4" y="10" />
                        <path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3" />
                      </svg>
                      <span><strong>{t("Secure Sharing")}:</strong> {t("Share securely with the company manager.")}</span>
                    </div>
                    {documentShareDraft.linkError && <p className="document-share-inline-error" role="alert">{documentShareDraft.linkError}</p>}
                    <div className="document-share-options">
                      <section className="document-share-option-card">
                        <div className="document-share-option-heading">
                          <span className="document-share-option-icon email">
                            <svg aria-hidden="true" fill="none" height="24" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="24">
                              <rect height="16" rx="2" width="20" x="2" y="4" />
                              <path d="m22 7-10 6L2 7" />
                            </svg>
                          </span>
                          <span>
                            <strong>{t("Send via email")}</strong>
                            <small>{t("Send the original document file from CountaDocs to any email address.")}</small>
                          </span>
                        </div>
                        <form
                          aria-busy={sendingDocumentEmail}
                          className="document-share-input-row"
                          noValidate
                          onSubmit={(event) => {
                            event.preventDefault();
                            sendDocumentViaEmail();
                          }}
                        >
                          <input
                            aria-label={t("Enter manager's email (e.g. manager@company.com)")}
                            aria-describedby={shareEmailError
                              ? "document-share-email-error"
                              : shareEmailNotice ? "document-share-email-status" : undefined}
                            aria-invalid={Boolean(shareEmailError)}
                            autoComplete="email"
                            onChange={(event) => {
                              setShareEmail(event.target.value);
                              setShareEmailNotice("");
                              setShareEmailError("");
                            }}
                            disabled={sendingDocumentEmail}
                            placeholder={t("Enter manager's email (e.g. manager@company.com)")}
                            type="email"
                            value={shareEmail}
                          />
                          <button
                            className="document-share-send-button"
                            disabled={sendingDocumentEmail}
                            type="submit"
                          >
                            {sendingDocumentEmail ? t("Sending...") : t("Send")}
                          </button>
                        </form>
                        <div className="document-email-provider-row">
                          <div className="document-email-provider-options">
                            <span className="document-email-provider-label">{t("Provider:")}</span>
                            <div aria-label={t("Provider:")} className="document-email-provider-pills" role="group">
                              {emailProviderOptions.map((option) => (
                                <button
                                  aria-pressed={emailProvider === option.id}
                                  className={`document-email-provider-pill${emailProvider === option.id ? " selected" : ""}`}
                                  key={option.id}
                                  onClick={() => selectEmailProvider(option.id)}
                                  disabled={sendingDocumentEmail}
                                  type="button"
                                >
                                  <EmailProviderIcon provider={option.id} />
                                  {option.label}
                                </button>
                              ))}
                            </div>
                          </div>
                          {shareEmailNotice && (
                            <p className="document-share-inline-success document-email-send-success" id="document-share-email-status" role="status">
                              <svg aria-hidden="true" fill="currentColor" viewBox="0 0 24 24">
                                <circle cx="12" cy="12" r="11" />
                                <path d="m7 12 3 3 7-7" fill="none" stroke="#fff" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
                              </svg>
                              <span className="document-email-send-success-text">{shareEmailNotice}</span>
                            </p>
                          )}
                          <label className="document-email-provider-remember">
                            <input
                              checked={rememberEmailProvider}
                              onChange={(event) => setRememberEmailProviderPreference(event.target.checked)}
                              disabled={sendingDocumentEmail}
                              type="checkbox"
                            />
                            <span>{t("Remember my choice")}</span>
                          </label>
                        </div>
                        {shareEmailError && <p className="document-share-inline-error" id="document-share-email-error" role="alert">{shareEmailError}</p>}
                      </section>
                      <section className="document-share-option-card">
                        <div className="document-share-option-heading">
                          <span className="document-share-option-icon whatsapp">
                            <svg aria-hidden="true" fill="currentColor" height="24" viewBox="0 0 24 24" width="24">
                              <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.247-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 0 1-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 0 1-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 0 1 2.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0 0 12.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 0 0 5.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 0 0-3.48-8.413Z" />
                            </svg>
                          </span>
                          <span>
                            <strong>{t("Send via WhatsApp")}</strong>
                            <small>{t("Opens WhatsApp with a secure link.")}</small>
                          </span>
                        </div>
                        <div className="document-share-input-row">
                          <input
                            aria-label={t("Enter phone number (e.g. +213 ...)")}
                            aria-describedby={sharePhoneError ? "document-share-phone-error" : undefined}
                            aria-invalid={Boolean(sharePhoneError)}
                            autoComplete="tel"
                            onChange={(event) => {
                              setSharePhone(event.target.value);
                              setSharePhoneError("");
                              setShareWhatsAppError("");
                              setShareWhatsAppNotice("");
                            }}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") sendDocumentViaWhatsApp();
                            }}
                            placeholder={t("Enter phone number (e.g. +213 ...)")}
                            type="tel"
                            value={sharePhone}
                          />
                          <button className="document-share-send-button" disabled={!documentShareDraft.url} onClick={() => sendDocumentViaWhatsApp()} type="button">
                            {t("Send")}
                          </button>
                        </div>
                        {sharePhoneError && <p className="document-share-inline-error" id="document-share-phone-error" role="alert">{sharePhoneError}</p>}
                        {shareWhatsAppError && <p className="document-share-inline-error" role="alert">{shareWhatsAppError}</p>}
                        {shareWhatsAppNotice && <p className="document-share-inline-success" role="status">{shareWhatsAppNotice}</p>}
                      </section>
                      <section className="document-share-option-card document-share-copy-card">
                        <div className="document-share-option-heading">
                          <span className="document-share-option-icon link">
                            <svg aria-hidden="true" fill="none" height="24" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="24">
                              <path d="M10 13a5 5 0 0 0 7.1 0l3-3A5 5 0 0 0 13 2.9l-1.7 1.7" />
                              <path d="M14 11a5 5 0 0 0-7.1 0l-3 3A5 5 0 0 0 11 21.1l1.7-1.7" />
                            </svg>
                          </span>
                          <span>
                            <strong>{t("Copy secure link")}</strong>
                            <small>{t("Copy view-only link to paste into messages or email.")}</small>
                          </span>
                        </div>
                        <button className="document-share-send-button copy" disabled={!documentShareDraft.url} onClick={() => void copySecureDocumentLink()} type="button">
                          <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="15">
                            <path d="M10 13a5 5 0 0 0 7.1 0l3-3A5 5 0 0 0 13 2.9l-1.7 1.7" />
                            <path d="M14 11a5 5 0 0 0-7.1 0l-3 3A5 5 0 0 0 11 21.1l1.7-1.7" />
                          </svg>
                          {t(secureLinkCopied ? "Copied!" : "Copy")}
                        </button>
                        {shareCopyError && <p className="document-share-inline-error" role="alert">{shareCopyError}</p>}
                      </section>
                    </div>
                    <div className="document-share-footer">
                      <p>{t("Secure links expire in 7 days.")}</p>
                      <button className="primary-button" onClick={closeDocumentShareDialog} type="button">
                        {t("Done")}
                      </button>
                    </div>
                  </section>
                </div>
              )}
            </>
          )}

          {view === "Clients" && (
            <>
              <div className="page-title-row client-page-title-row">
                <div>
                  <div className="date-eyebrow">{t("YOUR WORKSPACE")}</div>
                  <h1>{t("Clients")}</h1>
                  <p className="page-subtitle">{t("Manage your client relationships and their documents.")}</p>
                </div>
              </div>

              <section className={`content-card directory-card${showClientFilters ? " filters-open" : ""}`}>
                <div className="card-heading" style={{ alignItems: "flex-start" }}>
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                      <h2 className={selectedClient ? "selected-client-heading" : undefined}>
                        {selectedClient?.name ?? t("Your clients")}
                      </h2>
                      <button
                        aria-label={t("Edit")}
                        aria-pressed={clientEditMode}
                        onClick={() => setClientEditMode((current) => !current)}
                        style={{ display: "inline-flex", alignItems: "center", gap: 5, background: "none", border: 0, padding: 0, cursor: "pointer", color: clientEditMode ? "#0f766e" : "inherit", fontSize: 13, fontWeight: 600 }}
                        title={t("Edit")}
                        type="button"
                      >
                        <Icon name="pencil" size={15} />
                        <span>{t("Edit")}</span>
                      </button>
                    </div>
                    <p>{filteredClients.length} {t("client workspaces")}</p>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    {selectedClientId && (
                      <button className="text-button" onClick={() => setSelectedClientId(null)} type="button">
                        {t("View all")} <Icon name="chevron" size={15} />
                      </button>
                    )}
                    <button
                      className="primary-button"
                      onClick={() => { setEditingClient(null); setRequestClientMode(clients.length > 0 ? "existing" : "new"); setSelectedExistingClientId(clients[0]?.id ?? ""); setFormError(""); setShowRequestForm(true); }}
                      type="button"
                    >
                      <Icon name="plus" size={17} /> {t("New request")}
                    </button>
                  </div>
                </div>

                <p className="client-notification-help">{t("Messages and push alerts are available in the website and client app.")}</p>

                {/* Search bar + separate Filters button.
                    paddingInline keeps the row lined up with the heading/help text above
                    instead of touching the card's left edge. */}
                <div className="client-filter-row">
                  <label
                    className="client-directory-search"
                  >
                    <Icon name="search" size={16} />
                    <input
                      aria-label={t("Search")}
                      onChange={(event) => setSearch(event.target.value)}
                      placeholder={t("Search clients...")}
                      type="search"
                      value={search}
                    />
                  </label>

                  <div className="client-filter-control" ref={clientFiltersRef}>
                    <button
                      aria-controls="client-document-filter-menu"
                      aria-expanded={showClientFilters}
                      aria-haspopup="menu"
                      className="client-filter-trigger"
                      onClick={() => setShowClientFilters((open) => !open)}
                      type="button"
                    >
                      <Icon name="filter" size={16} />
                      <span>{t("Filters")}{clientFilter !== "all" ? " · 1" : ""}</span>
                    </button>

                    {showClientFilters && (
                      <div
                        id="client-document-filter-menu"
                        aria-label={t("Filter clients")}
                        className="client-filter-menu"
                        role="menu"
                      >
                        {Array.from(new Set([
                          "all",
                          ...templates.map((template) => template.title),
                          ...documentTypes.map((type) => type.label),
                          ...clients.map((client) => client.documentSet).filter(Boolean),
                        ])).map((option) => (
                          <button
                            aria-checked={clientFilter === option}
                            className={`client-filter-option${clientFilter === option ? " selected" : ""}`}
                            key={option}
                            onClick={() => { setClientFilter(option); setShowClientFilters(false); }}
                            role="menuitemradio"
                            type="button"
                          >
                            <span>{option === "all" ? t("All") : t(option)}</span>
                            {clientFilter === option && <Icon name="check" size={14} />}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                {clientNotice && <p className="client-notice" role="status">{clientNotice}</p>}
                {documentsError && <p className="notification-error client-page-error" role="alert">{documentsError}</p>}

                <div className="client-directory">
                  {filteredClients.map((client) => {
                    const clientRequests = accountantRequests.filter((request) =>
                      request.client_id !== null && client.id !== null && request.client_id === Number(client.id)
                    );
                    const clientKey = client.id ?? client.email;
                    const isRequestsExpanded = expandedClientRequestIds.has(clientKey);
                    return (
                    <article
                      className={`directory-row directory-row-grouped${isRequestsExpanded ? " expanded" : ""}`}
                      key={clientKey}
                    >
                      <div className="directory-row-main">
                        <div className="directory-copy">
                        <div className="directory-identity">
                          {clientRequests.length > 0 ? (
                            <button
                              aria-expanded={isRequestsExpanded}
                              aria-label={`${isRequestsExpanded ? "Collapse" : "Expand"} requests for ${client.name}`}
                              className="directory-request-toggle"
                              onClick={() => setExpandedClientRequestIds((current) => {
                                const next = new Set(current);
                                if (next.has(clientKey)) next.delete(clientKey);
                                else next.add(clientKey);
                                return next;
                              })}
                              type="button"
                            >
                              <Icon name="chevron" size={16} />
                            </button>
                          ) : (
                            <span aria-hidden="true" className="directory-request-toggle-spacer" />
                          )}
                          <div className={`client-avatar avatar-${client.color}`}>
                            {client.name.split(/\s+/).map((word) => word[0]).slice(0, 2).join("")}
                          </div>
                          <div className="directory-identity-copy">
                            <div className="directory-name-row">
                              <h3>
                                {client.name} <span className="request-divider">·</span>{" "}
                                <span className="directory-document-set">{t(client.documentSet)}</span>
                              </h3>
                              {clientRequests.length > 0 && (
                                <span className="directory-request-count">
                                  {clientRequests.length} {clientRequests.length === 1 ? "request" : "requests"}
                                </span>
                              )}
                              {clientEditMode && (
                                <button
                                  aria-label={`${t("Edit client details")} ${client.name}`}
                                  className="edit-client-button"
                                  disabled={!client.id || savingClient}
                                  onClick={() => editClientDetails(client)}
                                  style={{ width: "auto", display: "inline-flex", alignItems: "center", gap: 6, padding: "4px 10px" }}
                                  title={t("Edit client details")}
                                  type="button"
                                >
                                  <Icon name="pencil" size={14} />
                                  <span>{t("Edit")}</span>
                                </button>
                              )}
                            </div>
                            <span className="directory-company">{client.company}</span>
                          </div>
                        </div>
                        <div className="directory-contact">
                          <span className="directory-email">{client.email}</span>
                          <span className="directory-phone">{client.phone}</span>
                        </div>
                      </div>

                      <div className="directory-actions">
                        <button
                          aria-label={`${t("Uploads")} ${client.name} ${client.company}`}
                          className="uploads-button"
                          disabled={!client.id}
                          onClick={() => {
                            if (!client.id) return;
                            setView("Documents");
                            setDocumentClientId(client.id);
                            setDocumentSearch("");
                            setDocumentCategory("all");
                            setSelectedDocumentId(null);
                          }}
                          title={t("View client uploads")}
                          type="button"
                        >
                          <Icon name="fileStack" size={16} />
                          <span>{t("Uploads")}</span>
                          <span className="uploads-count">{client.id ? documentCountsByClient.get(client.id) ?? 0 : 0}</span>
                        </button>
                        <button
                          aria-label={`${t("Messages")} ${client.name} ${client.company}`}
                          className="client-messages-button"
                          disabled={!client.id}
                          onClick={() => { if (client.id) openConversation(client.id); }}
                          type="button"
                        >
                          <Icon name="message" size={15} />
                          <span>{t("Messages")}</span>
                        </button>
                        <button
                          aria-label={`${t("Deadline")} ${client.name} ${client.company}`}
                          className="client-deadline-button"
                          disabled={!client.id}
                          onClick={() => openDeadlineModal(client)}
                          title={t("Set submission deadline")}
                          type="button"
                        >
                          <Icon name="clock" size={15} />
                          <span>{t("Deadline")}</span>
                        </button>
                        <button
                          aria-label={`${t("Nudge")} ${client.name} ${client.company}`}
                          aria-pressed={nudgedClients.has(client.email)}
                          className={`nudge-button${nudgedClients.has(client.email) ? " nudged" : ""}`}
                          disabled={sendingNudgeTo !== null}
                          onClick={() => void sendClientNudge(client)}
                          title={t("Accountant reminder")}
                          type="button"
                        >
                          <BellIcon />
                          <span>{sendingNudgeTo === client.email ? t("Please wait…") : t(nudgedClients.has(client.email) ? "Nudge queued" : "Nudge")}</span>
                        </button>
                      </div>

                      <button
                        aria-label={`${t("Delete")} ${client.name}`}
                        className="delete-client-button"
                        disabled={!client.id || deletingClient}
                        onClick={() => {
                          setDocumentsError("");
                          setClientToDelete(client);
                        }}
                        title={t("Delete client")}
                        type="button"
                      >
                        <Icon name="close" size={15} />
                      </button>
                      </div>
                      {isRequestsExpanded && clientRequests.length > 0 && (
                        <div className="directory-request-children">
                          {clientRequests.map((request) => (
                            <div className="directory-request-child" key={request.id}>
                              <div>
                                <strong>{request.label}</strong>
                                <span>{request.status}</span>
                              </div>
                              <small>
                                {request.deadline_at
                                  ? `Due ${formatDateTime24(request.deadline_at, locale)}`
                                  : "No deadline set"}
                              </small>
                            </div>
                          ))}
                        </div>
                      )}
                    </article>
                    );
                  })}

                  {filteredClients.length === 0 && (
                    <div className="empty-state">
                      {search.trim()
                        ? `${t("No clients match")} “${search}”.`
                        : clientFilter !== "all"
                          ? `${t("No clients match")} “${t(clientFilter)}”.`
                          : t("No clients yet. Add your first client with New request.")}
                    </div>
                  )}
                </div>
              </section>
            </>
          )}

          {view === "Document Types" && (
            <>
              <div className="page-title-row">
                <div>
                  <div className="date-eyebrow">{t("SAVE TIME ON REPEAT WORK")}</div>
                  <h1>{t("Document Types")}</h1>
                  <p className="page-subtitle">{t("Create and manage document types for your client requests and uploads.")}</p>
                </div>
                <button
                  className="primary-button"
                  onClick={() => {
                    setNewDocumentTypeName("");
                    setNewDocumentTypeDescription("");
                    setDocumentTypeFormError("");
                    setEditingDocumentType(null);
                    setShowAddTypeModal(true);
                  }}
                  type="button"
                >
                  <Icon name="plus" size={17} /> {t("Add type")}
                </button>
              </div>
              {documentTypes.length > 0 ? (
                <div className="template-grid">
                  {documentTypes.map((option, index) => {
                    const label = option.isDefault ? t(option.label) : option.label;
                    const description = option.isDefault && option.description
                      ? t(option.description)
                      : (option.description || t("Custom document type."));
                    const color = option.color ?? documentTypeColors[index % documentTypeColors.length];
                    const matchingCount = documents.filter((document) => document.category === option.value).length;
                    return (
                      <article
                        className={`content-card template-card${option.value === "other" || option.label.trim().toLowerCase() === "other" ? " document-type-other" : ""}`}
                        key={option.value}
                      >
                        <button
                          aria-label={`${t("Edit")} ${label}`}
                          className="edit-type-button"
                          onClick={() => {
                            setEditingDocumentType(option);
                            setNewDocumentTypeName(option.isDefault ? t(option.label) : option.label);
                            setNewDocumentTypeDescription(option.description ?? "");
                            setDocumentTypeFormError("");
                            setShowAddTypeModal(true);
                          }}
                          title={`${t("Edit")} ${label}`}
                          type="button"
                        >
                          <Icon name="pencil" size={15} />
                        </button>
                        <button
                          aria-label={`${t("Delete")} ${label}`}
                          className="delete-type-button"
                          onClick={() => {
                            setDocumentNotice("");
                            setDocumentTypeToDelete(option);
                          }}
                          title={`${t("Delete")} ${label}`}
                          type="button"
                        >
                          <Icon name="close" size={15} />
                        </button>
                        <span className={`stat-icon ${color}`}><Icon name="templates" /></span>
                        <h2>{label}</h2>
                        <p>{description}</p>
                        <div className="template-footer">
                          <span>{matchingCount} {t(matchingCount === 1 ? "document" : "documents")}</span>
                          <button
                            className="text-button"
                            onClick={() => {
                              setEditingClient(null);
                              setNewService(option.label);
                              setRequestClientMode(clients.length > 0 ? "existing" : "new");
                              setSelectedExistingClientId(clients[0]?.id ?? "");
                              setShowCustomTypesPicker(
                                option.label === "Other" || customDocumentTypes.some((item) => item.label === option.label),
                              );
                              setFormError("");
                              setShowRequestForm(true);
                            }}
                            type="button"
                          >
                            {t("Use type")} <Icon name="chevron" size={14} />
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              ) : (
                <div className="content-card empty-state">
                  {t("No document types yet. Click Add type to create one.")}
                </div>
              )}
            </>
          )}

          {view === "Settings" && (
            <>
              <div className="page-title-row"><div><div className="date-eyebrow">{t("WORKSPACE PREFERENCES")}</div><h1>{t("Settings")}</h1><p className="page-subtitle">{t("Manage your CountaDocs workspace and profile.")}</p></div></div>
              <section className="content-card settings-card workspace-profile-card"><div className="card-heading"><div><h2>{t("Workspace profile")}</h2><p>{t("Your accounting practice details.")}</p></div></div><div className="settings-fields"><label>{t("Public Workspace ID")}<input readOnly value={publicWorkspaceId} style={{ fontFamily: "monospace", fontWeight: 700, color: "#163826", background: "#F9FAFB" }} /></label>
                <label>{t("Workspace name")}<input onChange={(event) => { setWorkspaceName(event.target.value); setSettingsNotice(""); }} placeholder={t("Enter your workspace name")} value={workspaceName} /></label><label>{t("Owner name")}<input readOnly value={profileName} /></label><label>{profileContactLabel}<input readOnly type={profileContactType} value={profileContact} /></label><label>{t("Recovery phone number")}<input autoComplete="tel" onChange={(event) => { setRecoveryPhone(event.target.value); setSettingsNotice(""); }} placeholder={t("e.g. +213 555 01 23 45")} type="tel" value={recoveryPhone} /><span className="settings-help">{t("Recovery information is demo-only and isn’t connected to account recovery yet.")}</span></label>{settingsNotice && <p className="settings-notice" role="status">{settingsNotice}</p>}<div className="settings-actions"><button className="primary-button" onClick={saveWorkspaceName} type="button">{t("Save changes")}</button><button className="cancel-button" disabled={authBusy} onClick={signOut} type="button">{t("Sign out")}</button></div></div></section>

              {/* Workspace Permanent Access Password + QR */}
              <section className="content-card settings-card" style={{ marginTop: "20px" }}>
                <div className="card-heading">
                  <div>
                    <h2>{t("Client Access Password & QR Code")}</h2>
                    <p>{t("Permanent credentials for your clients to enter or scan in the CountaDocs app. They never expire.")}</p>
                  </div>
                </div>
                <div style={{ padding: "20px", textAlign: "center" }}>
                  {renderWorkspaceAccessBody(185)}
                </div>
              </section>
            </>
          )}
          {view === "Manage Accountants" && (
            <WorkspaceTeam
              focusFileId={teamFileToFocus}
              focusMessageId={teamMessageToFocus}
              role="manager"
              workspaceId={authUser?.id}
            />
          )}
          <footer className="page-footer"><span>© 2026 CountaDocs</span><span>{t("Simple, secure client document collection.")}</span></footer>
        </div>
      </main>

      {pinReplacementMessage && (
        <div
          className="modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setPinReplacementMessage(null);
          }}
        >
          <section
            aria-describedby="replace-oldest-pin-description"
            aria-labelledby="replace-oldest-pin-title"
            aria-modal="true"
            className="request-modal pin-replacement-modal"
            role="alertdialog"
          >
            <div className="modal-heading">
              <div>
                <span className="modal-icon"><Icon name="pin" size={18} /></span>
                <h2 id="replace-oldest-pin-title">{t("Replace oldest pin?")}</h2>
                <p id="replace-oldest-pin-description">{t("Your pin will replace the oldest one.")}</p>
              </div>
            </div>
            <div className="modal-actions">
              <button className="cancel-button" onClick={() => setPinReplacementMessage(null)} type="button">
                {t("Cancel")}
              </button>
              <button
                className="primary-button"
                onClick={() => void toggleMessagePin(pinReplacementMessage, true)}
                type="button"
              >
                {t("Continue")}
              </button>
            </div>
          </section>
        </div>
      )}

      {showConnectClientsModal && (
        <div
          className="modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setShowConnectClientsModal(false);
          }}
        >
          <section
            aria-labelledby="connect-clients-title"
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
            {/* Header: Title + Subtitle + Close button without crowded grid */}
            <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", marginBottom: "16px", gap: "16px" }}>
              <div style={{ textAlign: "left", flex: 1 }}>
                <h2 id="connect-clients-title" style={{ margin: "0 0 3px", fontSize: "19px", fontWeight: 700, color: "#163826" }}>
                  {t("Connect Clients")}
                </h2>
                <div style={{ margin: "0 0 6px" }}><span style={{ display: "inline-block", background: "#F2F8F4", border: "1px solid #1E6543", color: "#166534", padding: "1px 7px", borderRadius: "4px", fontSize: "11px", fontWeight: 700 }}>Workspace: {publicWorkspaceId}</span></div>
                <p style={{ margin: 0, fontSize: "12px", color: "#6B7280", lineHeight: 1.5 }}>
                  {t("Share this QR code or access code with your clients so they can link to your workspace.")}
                </p>
              </div>
              <button
                aria-label={t("Close dialog")}
                className="icon-button"
                onClick={() => setShowConnectClientsModal(false)}
                type="button"
                style={{ flexShrink: 0, color: "#6B7280" }}
              >
                <Icon name="close" />
              </button>
            </div>

            <div style={{ padding: "4px 0" }}>
              {renderWorkspaceAccessBody(170)}
            </div>
          </section>
        </div>
      )}

      {showRequestForm && (
        <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) closeClientForm(); }}>
          <section aria-labelledby="request-modal-title" aria-modal="true" className={`request-modal${requestClientMode === "existing" ? " existing-client-request-modal" : ""}`} role="dialog">
            <div className="modal-heading">
              <div>
                <span className="modal-icon"><Icon name={editingClient ? "pencil" : "file"} size={19} /></span>
                <h2 id="request-modal-title">
                  {editingClient
                    ? t("Edit client details")
                    : requestClientMode === "existing"
                      ? t("New request")
                      : t("New client and request")}
                </h2>
                <p>
                  {editingClient
                    ? t("Update the client’s contact and document information.")
                    : requestClientMode === "existing"
                      ? t("Choose an existing client and the documents you need from them.")
                      : t("Enter the new client details and the documents you need from them.")}
                </p>
              </div>
              <button aria-label={t("Close dialog")} className="icon-button" onClick={closeClientForm} type="button"><Icon name="close" /></button>
            </div>
            <form onSubmit={createRequest}>
              {!editingClient && (
                <div aria-label="Client type" className="request-client-tabs" role="tablist">
                  <button aria-selected={requestClientMode === "existing"} className={requestClientMode === "existing" ? "active" : ""} onClick={() => setRequestClientMode("existing")} role="tab" type="button">
                    <Icon name="clients" size={16} /> Existing client
                  </button>
                  <button aria-selected={requestClientMode === "new"} className={requestClientMode === "new" ? "active" : ""} onClick={() => setRequestClientMode("new")} role="tab" type="button">
                    <Icon name="plus" size={16} /> New client
                  </button>
                </div>
              )}
              {(editingClient || requestClientMode === "new") ? (
              <>
              <label className="form-label">{t("Client full name")}<input autoFocus autoComplete="name" onChange={(event) => setNewClient(event.target.value)} placeholder={t("e.g. Amine Benali")} required value={newClient} /></label>
              <label className="form-label">{t("Company name")}<input autoComplete="organization" onChange={(event) => setNewCompany(event.target.value)} placeholder={t("e.g. ACME Accounting")} required value={newCompany} /></label>
              <label className="form-label">{t("Email address")}<input autoComplete="email" onChange={(event) => setNewEmail(event.target.value)} placeholder={t("name@company.com")} required type="email" value={newEmail} /></label>
              <div className="form-label">
                <label htmlFor="client-phone">{t("Phone number")}</label>
                <span className="phone-field">
                  <span className="country-picker" ref={countryPickerRef}>
                    <button
                      aria-expanded={countryPickerOpen}
                      aria-haspopup="listbox"
                      aria-label={`${t("Country code")}: ${selectedPhoneCountry.name} +${selectedPhoneCountry.callingCode}`}
                      className="country-picker-button"
                      onClick={() => {
                        setCountrySearch("");
                        setCountryPickerOpen((open) => !open);
                      }}
                      type="button"
                    >
                      <span>{flagForCountry(selectedPhoneCountry.country)} +{selectedPhoneCountry.callingCode}</span>
                      <span aria-hidden="true" className="country-picker-chevron">⌄</span>
                    </button>
                    {countryPickerOpen && (
                      <span className="country-picker-menu">
                        <input
                          aria-label={t("Search countries")}
                          autoComplete="off"
                          autoFocus
                          className="country-picker-search"
                          onChange={(event) => setCountrySearch(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Escape") setCountryPickerOpen(false);
                          }}
                          placeholder={t("Search countries")}
                          type="search"
                          value={countrySearch}
                        />
                        <span aria-label={t("Country code")} className="country-picker-options" role="listbox">
                          {filteredPhoneCountries.length > 0 ? filteredPhoneCountries.map(({ country, callingCode, name }) => (
                            <button
                              aria-selected={country === phoneCountry}
                              className="country-picker-option"
                              key={country}
                              onClick={() => {
                                setPhoneCountry(country);
                                setCountryPickerOpen(false);
                                setCountrySearch("");
                              }}
                              role="option"
                              type="button"
                            >
                              <span>{flagForCountry(country)} {name}</span>
                              <span>+{callingCode}</span>
                            </button>
                          )) : <span className="country-picker-empty">{t("No countries found")}</span>}
                        </span>
                      </span>
                    )}
                  </span>
                  <input
                    id="client-phone"
                    autoComplete="tel-national"
                    onChange={(event) => {
                      const recognized = recognizePhoneCountry(event.target.value, phoneCountry);
                      setPhoneCountry(recognized.country);
                      setNewPhone(recognized.phone);
                    }}
                    placeholder="555 01 23 45"
                    required
                    type="tel"
                    value={newPhone}
                  />
                </span>
                <span className="phone-help">{t("Choose a country code, or paste an international number to detect it automatically.")}</span>
              </div>
              </>
              ) : (
                <>
                  <div className="form-label">
                    <span>Select client</span>
                    <div className="existing-client-picker" ref={existingClientPickerRef}>
                      <button
                        aria-expanded={existingClientPickerOpen}
                        aria-haspopup="listbox"
                        className="existing-client-picker-button"
                        onClick={() => setExistingClientPickerOpen((open) => !open)}
                        type="button"
                      >
                        {(() => {
                          const client = clients.find((item) => item.id === selectedExistingClientId);
                          return client
                            ? `${client.name}${client.company ? ` (${client.company})` : ""}`
                            : "Choose a client...";
                        })()}
                        <span aria-hidden="true" className="document-set-picker-chevron">⌄</span>
                      </button>
                      {existingClientPickerOpen && (
                        <div className="existing-client-picker-menu" role="listbox">
                          {clients.map((client) => (
                            <button
                              aria-selected={selectedExistingClientId === client.id}
                              className={`existing-client-picker-option${selectedExistingClientId === client.id ? " selected" : ""}`}
                              key={client.id ?? client.email}
                              onClick={() => {
                                setSelectedExistingClientId(client.id ?? "");
                                setExistingClientPickerOpen(false);
                              }}
                              role="option"
                              type="button"
                            >
                              {client.name}{client.company ? ` (${client.company})` : ""}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                  {clients.find((client) => client.id === selectedExistingClientId) && (
                    <div className="existing-client-details">
                      <strong>Client details</strong>
                      {(() => {
                        const client = clients.find((item) => item.id === selectedExistingClientId)!;
                        return <>
                          <span>{client.email}</span>
                          <span>{client.phone}</span>
                          <span>{client.company}</span>
                        </>;
                      })()}
                    </div>
                  )}
                </>
              )}
              <div className="form-label">
                <label htmlFor="client-document-set">{t("Document set")}</label>
                <div className="document-set-picker" ref={documentSetPickerRef}>
                  <button
                    aria-expanded={documentSetPickerOpen}
                    aria-haspopup="listbox"
                    aria-controls="client-document-set-options"
                    className="document-set-picker-button"
                    id="client-document-set"
                    onClick={() => setDocumentSetPickerOpen((open) => !open)}
                    type="button"
                  >
                    <span>
                      {newService
                        ? (templates.some((template) => template.title === newService)
                          || documentTypes.some((type) => type.label === newService && type.isDefault)
                          ? t(newService)
                          : newService)
                        : t("Choose a document set...")}
                    </span>
                    <span aria-hidden="true" className="document-set-picker-chevron">⌄</span>
                  </button>
                  {documentSetPickerOpen && (
                    <div className="document-set-picker-menu" id="client-document-set-options" role="listbox">
                      <div aria-label={t("Request templates")} className="document-set-picker-group" role="group">
                        <span className="document-set-picker-heading">{t("Request templates")}</span>
                        {templates.map((template) => (
                          <button
                            aria-selected={newService === template.title}
                            className="document-set-picker-option"
                            key={template.title}
                            onClick={() => {
                              setNewService(template.title);
                              setShowCustomTypesPicker(false);
                              setDocumentSetPickerOpen(false);
                            }}
                            role="option"
                            type="button"
                          >
                            {t(template.title)}
                          </button>
                        ))}
                      </div>
                      {documentTypes.length > 0 && (
                        <div aria-label={t("Document types")} className="document-set-picker-group" role="group">
                          <span className="document-set-picker-heading">{t("Document types")}</span>
                          {documentTypes.map((type) => (
                            <button
                              aria-selected={newService === type.label}
                              className={`document-set-picker-option${type.value === "other" ? " document-set-picker-other" : ""}`}
                              key={type.value}
                              onClick={() => {
                                setNewService(type.label);
                                setShowCustomTypesPicker(
                                  type.label === "Other" || customDocumentTypes.some((item) => item.label === type.label),
                                );
                                setDocumentSetPickerOpen(false);
                              }}
                              role="option"
                              type="button"
                            >
                              {type.isDefault ? t(type.label) : type.label}
                            </button>
                          ))}
                        </div>
                      )}
                      {editingClient
                        && !templates.some((template) => template.title === editingClient.documentSet)
                        && !documentTypes.some((type) => type.label === editingClient.documentSet)
                        && (
                          <div className="document-set-picker-group" role="group">
                            <button
                              aria-selected={newService === editingClient.documentSet}
                              className="document-set-picker-option"
                              onClick={() => {
                                setNewService(editingClient.documentSet);
                                setDocumentSetPickerOpen(false);
                              }}
                              role="option"
                              type="button"
                            >
                              {t(editingClient.documentSet)}
                            </button>
                          </div>
                        )}
                    </div>
                  )}
                </div>
                {showCustomTypesPicker && customDocumentTypes.length > 0 && (
                  <div className="custom-document-types-picker">
                    <span className="custom-document-types-heading">{t("Added document types")}</span>
                    <div className="custom-document-types-list">
                      {documentTypes.some((type) => type.value === "other" || type.label === "Other") && (
                        <button
                          aria-pressed={newService === "Other"}
                          className={`custom-document-type-option${newService === "Other" ? " selected" : ""}`}
                          onClick={() => setNewService("Other")}
                          type="button"
                        >
                          {t("Other")}
                        </button>
                      )}
                      {customDocumentTypes.map((type) => (
                        <button
                          aria-pressed={newService === type.label}
                          className={`custom-document-type-option${newService === type.label ? " selected" : ""}`}
                          key={type.value}
                          onClick={() => setNewService(type.label)}
                          type="button"
                        >
                          {type.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
              {formError && <p className="form-error" role="alert">{formError}</p>}
              <div className="modal-actions">
                <button className="cancel-button" onClick={closeClientForm} type="button">{t("Cancel")}</button>
                <button className="primary-button" disabled={savingClient} type="submit">
                  {!editingClient && <span aria-hidden="true">+</span>}
                  {editingClient && <Icon name="check" size={16} />}
                  {savingClient
                    ? t("Please wait…")
                    : t(editingClient ? "Save client details" : requestClientMode === "existing" ? "Create request" : "Register client & create request")}
                </button>
              </div>
              <p className="demo-disclaimer">{t("Client records are saved to your workspace account.")}</p>
            </form>
          </section>
        </div>
      )}

      {deadlineClient && (
        <div
          className={`modal-backdrop${showDeadlineCountdown ? " deadline-countdown-backdrop" : ""}`}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeDeadlineModal();
          }}
        >
          <div className={`deadline-dialog-pair${showDeadlineCountdown ? " countdown-open" : ""}`}>
            <section
              aria-labelledby="client-deadline-modal-title"
              aria-modal="true"
              className="request-modal client-deadline-modal"
              role="dialog"
            >
              <div className="modal-heading">
                <div>
                  <span className="modal-icon"><Icon name="clock" size={19} /></span>
                  <h2 id="client-deadline-modal-title">{t("Set submission deadline")}</h2>
                  <p>{deadlineClient.name}</p>
                </div>
                <div className="deadline-modal-header-actions">
                  <button
                    aria-expanded={showDeadlineCountdown}
                    className="deadline-countdown-toggle"
                    disabled={!Number.isFinite(deadlinePreviewAt)}
                    onClick={() => setShowDeadlineCountdown((open) => !open)}
                    type="button"
                  >
                    <Icon name="clock" size={15} />
                    {t(showDeadlineCountdown ? "Hide Tracker" : "View Tracker")}
                  </button>
                  <button
                    aria-label={t("Close dialog")}
                    className="icon-button deadline-modal-close-button"
                    disabled={savingDeadline}
                    onClick={closeDeadlineModal}
                    type="button"
                  >
                    <Icon name="close" />
                  </button>
                </div>
              </div>
              <form onSubmit={saveClientDeadline}>
                <div className="deadline-edit-fields">
                  {deadlineClient.deadlineAt && (
                    <DeadlineCurrentSummary
                      deadlineAt={deadlineClient.deadlineAt}
                      draftDeadlineAt={deadlineDraftChanged ? deadlinePreviewAt : undefined}
                      now={deadlineClockTime}
                      locale={locale}
                      t={t}
                    />
                  )}
                  <label className="form-label" htmlFor="client-deadline-date">
                {t("Due date")}
                <input
                  className="deadline-date-input"
                  id="client-deadline-date"
                  min={toLocalDateTimeInputValue(new Date()).slice(0, 10)}
                  onChange={(event) => {
                    const nextDate = event.target.value;
                    setDeadlineDraftChanged(true);
                    setDeadlineDate(nextDate);
                    const localNow = toLocalDateTimeInputValue(new Date());
                    if (nextDate === localNow.slice(0, 10) && deadlineTime < localNow.slice(11, 16)) {
                      setDeadlineTime(localNow.slice(11, 16));
                    }
                  }}
                  required
                  type="date"
                  value={deadlineDate}
                />
              </label>
              <div className="form-label">
                <label htmlFor="client-deadline-time">{t("Due time")}</label>
                <div
                  className="deadline-time-picker"
                  style={{ display: "flex", alignItems: "center", gap: 8, direction: "ltr" }}
                >
                  <label
                    className="deadline-time-unit"
                    htmlFor="client-deadline-time"
                    style={{
                      position: "relative",
                      flex: 1,
                      minWidth: 0,
                      display: "grid",
                      alignContent: "center",
                      justifyItems: "center",
                      gap: 2,
                      padding: "10px 12px",
                      border: "1px solid rgba(34, 139, 94, 0.28)",
                      borderRadius: 8,
                      background: "rgba(34, 139, 94, 0.09)",
                      cursor: "pointer",
                      textAlign: "center",
                    }}
                  >
                    <select
                      aria-label={`${t("Due time")} (${t("Hour")})`}
                      id="client-deadline-time"
                      onChange={(event) => {
                        const minute = deadlineTime.slice(3, 5) || "00";
                        setDeadlineDraftChanged(true);
                        setDeadlineTime(`${event.target.value}:${minute}`);
                      }}
                      style={{
                        width: "100%",
                        height: 24,
                        padding: 0,
                        border: 0,
                        appearance: "none",
                        WebkitAppearance: "none",
                        background: "transparent",
                        color: "#163826",
                        fontSize: 16,
                        fontWeight: 700,
                        lineHeight: "24px",
                        textAlign: "center",
                        textAlignLast: "center",
                        cursor: "pointer",
                        fontVariantNumeric: "tabular-nums",
                      }}
                      value={deadlineTime.slice(0, 2) || "00"}
                    >
                      {hours24.map((hourOption) => (
                        <option key={hourOption} value={hourOption}>{hourOption}</option>
                      ))}
                    </select>
                    <span
                      className="deadline-time-unit-label"
                      style={{ display: "block", width: "100%", color: "#4b6b59", textAlign: "center" }}
                    >
                      {t("Hour")}
                    </span>
                    <span aria-hidden="true" className="deadline-time-unit-chevron">
                      <Icon name="chevronDown" size={14} />
                    </span>
                  </label>
                  <span
                    aria-hidden="true"
                    className="deadline-time-separator"
                    style={{ flex: "0 0 auto", color: "#3d6650", fontSize: 18, fontWeight: 700, lineHeight: 1 }}
                  >
                    :
                  </span>
                  <label
                    className="deadline-time-unit"
                    htmlFor="client-deadline-minute"
                    style={{
                      position: "relative",
                      flex: 1,
                      minWidth: 0,
                      display: "grid",
                      alignContent: "center",
                      justifyItems: "center",
                      gap: 2,
                      padding: "10px 12px",
                      border: "1px solid rgba(34, 139, 94, 0.28)",
                      borderRadius: 8,
                      background: "rgba(34, 139, 94, 0.09)",
                      cursor: "pointer",
                      textAlign: "center",
                    }}
                  >
                    <select
                      aria-label={`${t("Due time")} (${t("Minute")})`}
                      id="client-deadline-minute"
                      onChange={(event) => {
                        const hour = deadlineTime.slice(0, 2) || "00";
                        setDeadlineDraftChanged(true);
                        setDeadlineTime(`${hour}:${event.target.value}`);
                      }}
                      style={{
                        width: "100%",
                        height: 24,
                        padding: 0,
                        border: 0,
                        appearance: "none",
                        WebkitAppearance: "none",
                        background: "transparent",
                        color: "#163826",
                        fontSize: 16,
                        fontWeight: 700,
                        lineHeight: "24px",
                        textAlign: "center",
                        textAlignLast: "center",
                        cursor: "pointer",
                        fontVariantNumeric: "tabular-nums",
                      }}
                      value={deadlineTime.slice(3, 5) || "00"}
                    >
                      {minutes60.map((minuteOption) => (
                        <option key={minuteOption} value={minuteOption}>{minuteOption}</option>
                      ))}
                    </select>
                    <span
                      className="deadline-time-unit-label"
                      style={{ display: "block", width: "100%", color: "#4b6b59", textAlign: "center" }}
                    >
                      {t("Minute")}
                    </span>
                    <span aria-hidden="true" className="deadline-time-unit-chevron">
                      <Icon name="chevronDown" size={14} />
                    </span>
                  </label>
                </div>
              </div>
            </div>
            {deadlineError && <p className="form-error" role="alert">{deadlineError}</p>}
            <div className="modal-actions">
              {deadlineClient.deadlineAt && (
                <button
                  className="deadline-clear-button"
                  disabled={savingDeadline}
                  onClick={() => void removeClientDeadline()}
                  type="button"
                >
                  {t("Remove deadline")}
                </button>
              )}
              <button className="cancel-button" disabled={savingDeadline} onClick={closeDeadlineModal} type="button">
                {t("Cancel")}
              </button>
              <button className="primary-button" disabled={savingDeadline} type="submit">
                <Icon name="clock" size={15} />
                {savingDeadline ? t("Please wait…") : t(deadlineClient.deadlineAt ? "Update Deadline" : "Set Deadline")}
              </button>
            </div>
          </form>
        </section>
        {showDeadlineCountdown && Number.isFinite(deadlinePreviewAt) && (
          <DeadlineTimerPreview
            deadlineAt={deadlinePreviewAt}
            now={deadlineClockTime}
            endText={`${t("Ends on")} ${formatDateTime24(deadlinePreviewAt, locale, getDeviceTimeZone())}`}
            onClose={() => setShowDeadlineCountdown(false)}
            t={t}
          />
        )}
      </div>
    </div>
  )}

      {confirmingDeadlineRemoval && (
        <div
          className="modal-backdrop deadline-removal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setConfirmingDeadlineRemoval(false);
          }}
        >
          <section
            aria-labelledby="deadline-removal-confirmation"
            aria-modal="true"
            className="request-modal deadline-removal-confirm"
            role="alertdialog"
          >
            <p id="deadline-removal-confirmation">{t("Are you sure you want to remove this deadline?")}</p>
            <div className="modal-actions">
              <button
                className="cancel-button"
                disabled={savingDeadline}
                onClick={() => setConfirmingDeadlineRemoval(false)}
                type="button"
              >
                {t("Cancel")}
              </button>
              <button
                className="primary-button"
                disabled={savingDeadline}
                onClick={() => void confirmRemoveClientDeadline()}
                ref={deadlineRemovalConfirmRef}
                type="button"
              >
                {savingDeadline ? t("Please wait…") : t("OK")}
              </button>
            </div>
          </section>
        </div>
      )}

      {showAddTypeModal && (
        <div
          className="modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setShowAddTypeModal(false);
              setEditingDocumentType(null);
            }
          }}
        >
          <section aria-labelledby="add-type-modal-title" aria-modal="true" className="request-modal" role="dialog">
            <div className="modal-heading">
              <div>
                <span className="modal-icon"><Icon name="templates" size={19} /></span>
                <h2 id="add-type-modal-title">{editingDocumentType ? t("Edit document type") : t("Add document type")}</h2>
                <p>{editingDocumentType ? t("Update this shared workspace document request.") : t("Add a new document type for your requests and uploads.")}</p>
              </div>
              <button
                aria-label={t("Close dialog")}
                className="icon-button"
                onClick={() => setShowAddTypeModal(false)}
                type="button"
              >
                <Icon name="close" />
              </button>
            </div>
            <form onSubmit={addDocumentType}>
              <label className="form-label">
                {t("Type name")}
                <input
                  autoFocus
                  maxLength={40}
                  onChange={(event) => {
                    setNewDocumentTypeName(event.target.value);
                    if (documentTypeFormError) setDocumentTypeFormError("");
                  }}
                  placeholder={t("e.g. Balance sheet")}
                  required
                  type="text"
                  value={newDocumentTypeName}
                />
              </label>
              <label className="form-label">
                <span>{t("Description")} ({t("Optional")})</span>
                <input
                  maxLength={120}
                  onChange={(event) => setNewDocumentTypeDescription(event.target.value)}
                  placeholder={t("e.g. Annual balance sheet and notes.")}
                  type="text"
                  value={newDocumentTypeDescription}
                />
              </label>
              {documentTypeFormError && <p className="form-error" role="alert">{documentTypeFormError}</p>}
              <div className="modal-actions">
                <button className="cancel-button" onClick={() => { setShowAddTypeModal(false); setEditingDocumentType(null); }} type="button">
                  {t("Cancel")}
                </button>
                <button className="primary-button" disabled={!newDocumentTypeName.trim()} type="submit">
                  <Icon name={editingDocumentType ? "check" : "plus"} size={16} /> {editingDocumentType ? t("Save type") : t("Add type")}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}

      {documentTypeToDelete && (
        <div
          className="modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setDocumentTypeToDelete(null);
          }}
        >
          <section aria-labelledby="delete-type-title" aria-modal="true" className="request-modal delete-client-modal" role="alertdialog">
            <div className="modal-heading">
              <div>
                <span className="modal-icon delete-modal-icon"><Icon name="close" size={19} /></span>
                <h2 id="delete-type-title">{t("Delete document type")}</h2>
                <p>
                  {t("Are you sure you want to delete")}{" "}
                  <strong>{documentTypeToDelete.isDefault ? t(documentTypeToDelete.label) : documentTypeToDelete.label}</strong>?{" "}
                  {t("Existing uploaded files will remain accessible under All.")}
                </p>
                {documentNotice && <p className="form-error" role="alert">{documentNotice}</p>}
              </div>
              <button
                aria-label={t("Close dialog")}
                className="icon-button"
                onClick={() => setDocumentTypeToDelete(null)}
                type="button"
              >
                <Icon name="close" />
              </button>
            </div>
            <div className="modal-actions">
              <button className="cancel-button" onClick={() => setDocumentTypeToDelete(null)} type="button">
                {t("Cancel")}
              </button>
              <button
                className="delete-confirm-button"
                onClick={() => removeDocumentType(documentTypeToDelete.value)}
                type="button"
              >
                {t("Delete type")}
              </button>
            </div>
          </section>
        </div>
      )}

      {clientToDelete && (
        <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !deletingClient) setClientToDelete(null); }}>
          <section aria-labelledby="delete-client-title" aria-modal="true" className="request-modal delete-client-modal" role="alertdialog">
            <div className="modal-heading">
              <div>
                <span className="modal-icon delete-modal-icon"><Icon name="close" size={19} /></span>
                <h2 id="delete-client-title">{t("Delete client")}</h2>
                <p>{t("Are you sure you want to delete")} <strong>{clientToDelete.name}</strong>? {t("This will also permanently remove all their uploaded documents.")}</p>
              </div>
              <button aria-label={t("Close dialog")} className="icon-button" disabled={deletingClient} onClick={() => setClientToDelete(null)} type="button"><Icon name="close" /></button>
            </div>
            {documentsError && <p className="form-error" role="alert">{documentsError}</p>}
            <div className="modal-actions">
              <button className="cancel-button" disabled={deletingClient} onClick={() => setClientToDelete(null)} type="button">{t("Cancel")}</button>
              <button className="delete-confirm-button" disabled={deletingClient} onClick={() => void deleteClient(clientToDelete)} type="button">
                {deletingClient ? t("Please wait…") : t("Delete client")}
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}