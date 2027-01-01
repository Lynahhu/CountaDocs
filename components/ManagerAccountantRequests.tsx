"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import DeadlineTimerPreview from "@/components/DeadlineTimerPreview";
import { getAccountantRequestTiming, type AccountantRequestStatus } from "@/lib/accountant-request-time";
import { useLocale } from "@/lib/locale";
import { getSupabaseClient } from "@/lib/supabase";
import { translate } from "@/lib/translations";

type Accountant = { id: string; name: string; email: string };
type DocumentType = { value: string; label: string; description: string | null };
type Client = { id: string; name: string; company_name: string };
type RequestFile = {
  id: string;
  accountant_request_id: string;
  accountant_id: string;
  document_type: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  created_at: string;
  signed_url: string;
};
type AccountantRequest = {
  id: string;
  accountant_id: string;
  client_id: string | null;
  document_type: string;
  label: string;
  description: string | null;
  required_document_count: number;
  deadline_at: string | null;
  status: AccountantRequestStatus;
  submitted_at: string | null;
  created_at: string;
  updated_at: string;
  client: Client | null;
  files: RequestFile[];
};
type RequestData = {
  accountants: Accountant[];
  documentTypes: DocumentType[];
  clients: Client[];
  requests: AccountantRequest[];
};

function formatDeadline(value: string, locale?: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "Invalid deadline"
    : new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
      hourCycle: "h23",
    }).format(date);
}

function toLocalDateTimeInput(value: string | null) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function formatFileSize(size: number) {
  return size < 1024 * 1024
    ? `${Math.max(1, Math.round(size / 1024))} KB`
    : `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function getRequestSubmissionState(request: AccountantRequest) {
  const requiredCount = Math.max(1, request.required_document_count);
  if (request.status === "cancelled") {
    return {
      status: request.status,
      submittedAt: null,
      uploadedCount: request.files.length,
      requiredCount,
    };
  }

  const uploadedCount = Math.min(request.files.length, requiredCount);
  const isComplete = request.files.length >= requiredCount;
  const completionFile = isComplete
    ? request.files
      .slice()
      .sort((left, right) => Date.parse(left.created_at) - Date.parse(right.created_at))[0]
    : null;

  return {
    status: isComplete ? "submitted" as const : "pending" as const,
    submittedAt: isComplete ? request.submitted_at ?? completionFile?.created_at ?? null : null,
    uploadedCount,
    requiredCount,
  };
}

export default function ManagerAccountantRequests({
  accessToken,
  headers,
  managerId,
  refreshSignal = 0,
  onRequestsChanged,
}: {
  accessToken: string;
  headers: Record<string, string>;
  managerId: string;
  refreshSignal?: number;
  onRequestsChanged?: () => void;
}) {
  const locale = useLocale();
  const localeTag = locale === "fr" ? "fr-DZ" : locale === "ar" ? "ar-DZ" : "en-DZ";
  const t = (text: string) => translate(locale, text);
  const [data, setData] = useState<RequestData>({
    accountants: [],
    documentTypes: [],
    clients: [],
    requests: [],
  });
  const [expandedAccountantIds, setExpandedAccountantIds] = useState<Set<string>>(() => new Set());
  const [deadlineDrafts, setDeadlineDrafts] = useState<Record<string, string>>({});
  const [docTypeDrafts, setDocTypeDrafts] = useState<Record<string, string>>({});
  const [clientDrafts, setClientDrafts] = useState<Record<string, string>>({});
  const [newDeadlineDrafts, setNewDeadlineDrafts] = useState<Record<string, string>>({});
  const [trackedRequestId, setTrackedRequestId] = useState<string | null>(null);
  const [nudgingRequestIds, setNudgingRequestIds] = useState<Set<string>>(() => new Set());
  const nudgingRequestIdsRef = useRef(new Set<string>());
  const [nudgedRequestIds, setNudgedRequestIds] = useState<Set<string>>(() => new Set());
  const nudgeResetTimersRef = useRef(new Map<string, number>());
  const [now, setNow] = useState(() => Date.now());
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const timers = nudgeResetTimersRef.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!accessToken) return;
    try {
      const response = await fetch("/api/team/accountant-requests", {
        cache: "no-store",
        headers,
      });
      const result = await response.json() as { data?: RequestData; error?: string };
      if (!response.ok || !result.data) {
        throw new Error(result.error || "Could not load Accountant document requests.");
      }
      setData(result.data);
      setDeadlineDrafts((current) => {
        const next = { ...current };
        for (const request of result.data!.requests) {
          if (!(request.id in next)) next[request.id] = toLocalDateTimeInput(request.deadline_at);
        }
        return next;
      });
      setError("");
    } catch (loadError: unknown) {
      setError(loadError instanceof Error ? loadError.message : "Could not load Accountant document requests.");
    } finally {
      setLoading(false);
    }
  }, [accessToken, headers]);

  useEffect(() => {
    void Promise.resolve().then(refresh);
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    const syncInterval = window.setInterval(() => void refresh(), 5000);
    const handleFocus = () => void refresh();
    window.addEventListener("focus", handleFocus);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(syncInterval);
      window.removeEventListener("focus", handleFocus);
    };
  }, [refresh, refreshSignal]);

  useEffect(() => {
    const supabase = getSupabaseClient();
    if (!supabase || !accessToken || !managerId) return;
    supabase.realtime.setAuth(accessToken);
    const channel = supabase
      .channel(`manager-accountant-requests:${managerId}`)
      .on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "accountant_document_requests",
        filter: `manager_id=eq.${managerId}`,
      }, () => {
        void refresh();
        onRequestsChanged?.();
      })
      .on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "accountant_private_documents",
        filter: `manager_id=eq.${managerId}`,
      }, () => {
        void refresh();
        onRequestsChanged?.();
      })
      .on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "workspace_members",
        filter: `manager_id=eq.${managerId}`,
      }, () => void refresh())
      .on("postgres_changes", {
        event: "*",
        schema: "public",
        table: "clients",
        filter: `manager_id=eq.${managerId}`,
      }, () => void refresh())
      .subscribe();
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [accessToken, managerId, onRequestsChanged, refresh]);

  const requestsByAccountant = useMemo(() => {
    const grouped = new Map<string, AccountantRequest[]>();
    for (const request of data.requests) {
      const requests = grouped.get(request.accountant_id) ?? [];
      requests.push(request);
      grouped.set(request.accountant_id, requests);
    }
    return grouped;
  }, [data.requests]);

  const trackedRequest = useMemo(
    () => data.requests.find((request) => request.id === trackedRequestId) ?? null,
    [data.requests, trackedRequestId],
  );

  function toggleAccountantGroup(accountantId: string) {
    setExpandedAccountantIds((current) => {
      const next = new Set(current);
      if (next.has(accountantId)) next.delete(accountantId);
      else next.add(accountantId);
      return next;
    });
  }

  async function createRequest(accountantId: string) {
    const selectedType = docTypeDrafts[accountantId] || data.documentTypes[0]?.value || "";
    const selectedClient = clientDrafts[accountantId] || "";
    const deadlineInput = newDeadlineDrafts[accountantId] || "";
    if (!selectedType || working) return;
    setWorking(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/team/accountant-requests", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          accountantId,
          documentType: selectedType,
          clientId: selectedClient || null,
          deadlineAt: deadlineInput ? new Date(deadlineInput).toISOString() : null,
        }),
      });
      const result = await response.json() as {
        error?: string;
        notificationDelivery?: {
          error?: string;
          pushDelivery?: {
            status?: string;
            sent?: number;
            failed?: number;
            errors?: Array<{ statusCode?: number | null; message?: string }>;
          };
        };
      };
      if (!response.ok) throw new Error(result.error || "Could not create the document request.");
      const notification = result.notificationDelivery;
      const pushDelivery = notification?.pushDelivery;
      const pushSent = pushDelivery?.sent ?? 0;
      const pushFailed = pushDelivery?.failed ?? 0;
      const firstError = pushDelivery?.errors?.[0];
      const detail = firstError
        ? `${firstError.statusCode ? `(HTTP ${firstError.statusCode}) ` : ""}${firstError.message ?? ""}`
        : "";
      const notice = notification?.error
        ? `Document request added, but notification creation failed (${notification.error}).`
        : pushSent > 0
          ? pushFailed > 0
            ? `Document request added. Push partially delivered: ${pushSent} accepted, ${pushFailed} failed. ${detail}`
            : "Document request added. Push notification accepted."
          : pushDelivery?.status === "not_configured"
            ? "Document request added, but background push is not configured on the server."
            : pushDelivery?.status === "no_subscriptions"
              ? "Document request added. No push-enabled Accountant device found yet."
              : "Document request added, but push delivery was not confirmed.";
      setNotice(notice);
      setNewDeadlineDrafts((current) => ({ ...current, [accountantId]: "" }));
      setExpandedAccountantIds((current) => new Set(current).add(accountantId));
      await refresh();
      onRequestsChanged?.();
    } catch (actionError: unknown) {
      setError(actionError instanceof Error ? actionError.message : "Could not create the document request.");
    } finally {
      setWorking(false);
    }
  }

  async function updateDeadline(request: AccountantRequest) {
    if (working) return;
    const draft = deadlineDrafts[request.id] ?? "";
    setWorking(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/team/accountant-requests", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          id: request.id,
          deadlineAt: draft ? new Date(draft).toISOString() : null,
        }),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error || "Could not update the deadline.");
      setNotice("Deadline updated.");
      await refresh();
      onRequestsChanged?.();
    } catch (actionError: unknown) {
      setError(actionError instanceof Error ? actionError.message : "Could not update the deadline.");
    } finally {
      setWorking(false);
    }
  }

  async function cancelRequest(request: AccountantRequest) {
    if (working || !window.confirm(`Cancel the request for “${request.label}”?`)) return;
    setWorking(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/team/accountant-requests", {
        method: "DELETE",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ id: request.id }),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error || "Could not cancel the request.");
      setNotice("Request cancelled.");
      await refresh();
      onRequestsChanged?.();
    } catch (actionError: unknown) {
      setError(actionError instanceof Error ? actionError.message : "Could not cancel the request.");
    } finally {
      setWorking(false);
    }
  }

  async function sendRequestNudge(request: AccountantRequest) {
    if (nudgingRequestIdsRef.current.has(request.id) || nudgedRequestIds.has(request.id)) return;
    nudgingRequestIdsRef.current.add(request.id);
    setNudgingRequestIds((current) => new Set(current).add(request.id));
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/team/nudge", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ requestId: request.id, type: "nudge" }),
        signal: AbortSignal.timeout(30_000),
      });
      const result = await response.json() as {
        error?: string;
        data?: {
          sentCount?: number;
          pushDelivery?: {
            status?: string;
            sent?: number;
            failed?: number;
            errors?: Array<{ statusCode?: number | null; message?: string }>;
          };
        };
      };
      if (!response.ok || typeof result.data?.sentCount !== "number") {
        throw new Error(result.error || "Could not send the nudge.");
      }
      setNudgedRequestIds((current) => new Set(current).add(request.id));
      const timer = window.setTimeout(() => {
        setNudgedRequestIds((current) => {
          const next = new Set(current);
          next.delete(request.id);
          return next;
        });
        nudgeResetTimersRef.current.delete(request.id);
      }, 5_000);
      const previousTimer = nudgeResetTimersRef.current.get(request.id);
      if (previousTimer !== undefined) window.clearTimeout(previousTimer);
      nudgeResetTimersRef.current.set(request.id, timer);
      const delivery = result.data.pushDelivery;
      const firstError = delivery?.errors?.[0];
      const detail = firstError
        ? `${firstError.statusCode ? `(HTTP ${firstError.statusCode}) ` : ""}${firstError.message ?? ""}`
        : "";
      const pushNotice = (delivery?.sent ?? 0) > 0
        ? delivery?.failed
          ? `Push partially delivered: ${delivery.sent} accepted, ${delivery.failed} failed. ${detail}`
          : "Push notification accepted."
        : delivery?.status === "not_configured"
          ? "Background push is not configured on the server."
          : delivery?.status === "no_subscriptions"
            ? "No push-enabled Accountant device found yet."
            : `Push delivery failed. ${detail}`;
      setNotice(`Nudge sent. ${pushNotice}`);
      void refresh();
      onRequestsChanged?.();
    } catch (actionError: unknown) {
      const message = actionError instanceof DOMException && actionError.name === "TimeoutError"
        ? "The nudge request timed out. Check your connection and try again."
        : actionError instanceof Error ? actionError.message : "Could not send the nudge.";
      setError(message);
    } finally {
      nudgingRequestIdsRef.current.delete(request.id);
      setNudgingRequestIds((current) => {
        const next = new Set(current);
        next.delete(request.id);
        return next;
      });
    }
  }

  return (
    <section className="team-card manager-accountant-requests">
      <div className="team-card-heading">
        <div>
          <h2>Document requests by Accountant</h2>
          <p>Requests are grouped by Accountant. Click an Accountant to expand their individual requests, deadlines, timers, and submissions.</p>
        </div>
        <span className="manager-accountant-total-badge">
          {data.accountants.length} {data.accountants.length === 1 ? "accountant" : "accountants"}
        </span>
      </div>
      {error && <p className="team-error" role="alert">{error}</p>}
      {notice && <p className="team-success" role="status">{notice}</p>}
      {loading ? (
        <p className="team-muted" role="status">Loading Accountant requests…</p>
      ) : data.accountants.length === 0 ? (
        <p className="team-muted">Connect an Accountant using their QR code or access code to assign document requests.</p>
      ) : (
        <div className="manager-accountant-groups">
          {data.accountants.map((accountant) => {
            const requests = requestsByAccountant.get(accountant.id) ?? [];
            const activeRequests = requests.filter((request) => request.status !== "cancelled");
            const isExpanded = expandedAccountantIds.has(accountant.id);
            let pendingCount = 0;
            let submittedCount = 0;
            let overdueCount = 0;
            for (const request of activeRequests) {
              const submission = getRequestSubmissionState(request);
              const timing = getAccountantRequestTiming(submission.status, request.deadline_at, now, submission.submittedAt);
              if (timing.displayStatus === "Submitted") submittedCount += 1;
              else if (timing.displayStatus === "Overdue") overdueCount += 1;
              else pendingCount += 1;
            }
            const defaultDocType = docTypeDrafts[accountant.id] || data.documentTypes[0]?.value || "";
            const defaultClientId = clientDrafts[accountant.id] || "";
            const defaultNewDeadline = newDeadlineDrafts[accountant.id] || "";

            return (
              <div className={`manager-accountant-group${isExpanded ? " expanded" : ""}`} key={accountant.id}>
                <button
                  aria-expanded={isExpanded}
                  className="manager-accountant-summary"
                  onClick={() => toggleAccountantGroup(accountant.id)}
                  type="button"
                >
                  <span aria-hidden="true" className="manager-accountant-avatar">
                    {(accountant.name || accountant.email || "A").slice(0, 1).toUpperCase()}
                  </span>
                  <span className="manager-accountant-identity">
                    <span className="manager-accountant-title-row">
                      <span className="manager-accountant-role-tag">ACCOUNTANT</span>
                      <strong>{accountant.email || accountant.name}</strong>
                    </span>
                    <small>{accountant.name}{accountant.email && accountant.name !== accountant.email ? ` · ${accountant.email}` : ""}</small>
                  </span>
                  <span className="manager-accountant-summary-badges">
                    <span className="manager-accountant-count">
                      {activeRequests.length} {activeRequests.length === 1 ? "request" : "requests"}
                    </span>
                    {pendingCount > 0 && <span className="manager-count-pill pending">{pendingCount} pending</span>}
                    {submittedCount > 0 && <span className="manager-count-pill submitted">{submittedCount} submitted</span>}
                    {overdueCount > 0 && <span className="manager-count-pill overdue">{overdueCount} overdue</span>}
                  </span>
                  <span aria-hidden="true" className="manager-accountant-arrow">
                    <svg fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.2" viewBox="0 0 24 24" width="16">
                      <path d="m9 6 6 6-6 6" />
                    </svg>
                  </span>
                </button>

                {isExpanded && (
                  <div className="manager-accountant-group-content">
                    {requests.length > 0 ? (
                      <div className="manager-accountant-request-list">
                        {requests.map((request) => {
                          const submission = getRequestSubmissionState(request);
                          const timing = getAccountantRequestTiming(submission.status, request.deadline_at, now, submission.submittedAt);
                          const hasDeadline = request.deadline_at !== null && Number.isFinite(Date.parse(request.deadline_at));
                          return (
                            <article className={`manager-accountant-request manager-request-${timing.displayStatus.toLowerCase()}`} key={request.id}>
                              <div className="manager-accountant-request-main">
                                <div className="manager-accountant-request-info">
                                  <div className="manager-accountant-request-title">
                                    <strong>{request.label}</strong>
                                    <span className={`manager-request-status manager-request-status-${timing.displayStatus.toLowerCase()}`}>
                                      {timing.displayStatus}
                                    </span>
                                  </div>
                                  <small>
                                    {request.client
                                      ? `${request.client.name}${request.client.company_name ? ` · ${request.client.company_name}` : ""}`
                                      : "Workspace request"}
                                  </small>
                                  <small className="manager-request-progress">
                                    {submission.uploadedCount} / {submission.requiredCount} uploaded
                                  </small>
                                </div>
                                <div className="manager-request-deadline">
                                  <span>
                                    {request.deadline_at ? `Due ${formatDeadline(request.deadline_at)}` : "No deadline set"}
                                  </span>
                                  <strong className={`manager-request-timer manager-request-timer-${timing.displayStatus.toLowerCase()}`}>
                                    {timing.timerText}
                                  </strong>
                                  {hasDeadline && (
                                    <button
                                      className="client-deadline-button manager-request-tracker-btn"
                                      onClick={() => setTrackedRequestId(request.id)}
                                      type="button"
                                    >
                                      Tracker
                                    </button>
                                  )}
                                </div>
                              </div>
                              <div className="manager-request-actions">
                                {submission.status === "pending" && (
                                  <>
                                    <label>
                                      Deadline
                                      <input
                                        onChange={(event) => setDeadlineDrafts((current) => ({
                                          ...current,
                                          [request.id]: event.target.value,
                                        }))}
                                        type="datetime-local"
                                        value={deadlineDrafts[request.id] ?? toLocalDateTimeInput(request.deadline_at)}
                                      />
                                    </label>
                                    <button className="secondary-button" disabled={working} onClick={() => void updateDeadline(request)} type="button">
                                      Save deadline
                                    </button>
                                    <button className="team-text-button" disabled={working} onClick={() => void cancelRequest(request)} type="button">
                                      Cancel request
                                    </button>
                                  </>
                                )}
                                <button
                                  className="secondary-button"
                                  disabled={submission.status !== "pending" || nudgingRequestIds.has(request.id) || nudgedRequestIds.has(request.id)}
                                  onClick={() => void sendRequestNudge(request)}
                                  type="button"
                                >
                                  {t(nudgingRequestIds.has(request.id)
                                    ? "Sending…"
                                    : nudgedRequestIds.has(request.id) ? "Nudged" : "Nudge")}
                                </button>
                              </div>
                              {submission.submittedAt && (
                                <small className="manager-request-submitted-at">
                                  Submitted {formatDeadline(submission.submittedAt)}
                                </small>
                              )}
                              {request.files.length > 0 && (
                                <div className="manager-request-files">
                                  {request.files.map((file) => (
                                    <a href={file.signed_url} key={file.id} rel="noreferrer" target="_blank">
                                      <span>{file.file_name}</span>
                                      <small>{formatFileSize(file.size_bytes)} · {formatDeadline(file.created_at)}</small>
                                    </a>
                                  ))}
                                </div>
                              )}
                            </article>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="team-muted">No document requests for this Accountant yet.</p>
                    )}
                    {data.documentTypes.length > 0 ? (
                      <div className="manager-add-request">
                        <label>
                          Document
                          <select
                            onChange={(event) => setDocTypeDrafts((current) => ({
                              ...current,
                              [accountant.id]: event.target.value,
                            }))}
                            value={defaultDocType}
                          >
                            {data.documentTypes.map((type) => (
                              <option key={type.value} value={type.value}>{type.label}</option>
                            ))}
                          </select>
                        </label>
                        <label>
                          Client (optional)
                          <select
                            onChange={(event) => setClientDrafts((current) => ({
                              ...current,
                              [accountant.id]: event.target.value,
                            }))}
                            value={defaultClientId}
                          >
                            <option value="">Workspace request</option>
                            {data.clients.map((client) => (
                              <option key={client.id} value={client.id}>
                                {client.name}{client.company_name ? ` · ${client.company_name}` : ""}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label>
                          Deadline (optional)
                          <input
                            onChange={(event) => setNewDeadlineDrafts((current) => ({
                              ...current,
                              [accountant.id]: event.target.value,
                            }))}
                            type="datetime-local"
                            value={defaultNewDeadline}
                          />
                        </label>
                        <button
                          className="primary-button"
                          disabled={working || !defaultDocType}
                          onClick={() => void createRequest(accountant.id)}
                          type="button"
                        >
                          {working ? "Saving…" : "Add request"}
                        </button>
                      </div>
                    ) : (
                      <p className="team-muted">Add an enabled document type before creating requests.</p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {trackedRequest && trackedRequest.deadline_at && (
        <div
          className="modal-backdrop deadline-countdown-backdrop accountant-deadline-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setTrackedRequestId(null);
          }}
        >
          <section
            aria-labelledby="manager-request-tracker-title"
            aria-modal="true"
            className="accountant-deadline-dialog"
            role="dialog"
          >
            <DeadlineTimerPreview
              deadlineAt={Date.parse(trackedRequest.deadline_at)}
              endText={`${t(trackedRequest.label)} · ${t("Due")} ${formatDeadline(trackedRequest.deadline_at, localeTag)}`}
              headingId="manager-request-tracker-title"
              locale={locale}
              now={now}
              onClose={() => setTrackedRequestId(null)}
              status={getRequestSubmissionState(trackedRequest).status}
              submittedAt={getRequestSubmissionState(trackedRequest).submittedAt}
              t={t}
              variant="accountantModal"
            />
          </section>
        </div>
      )}
    </section>
  );
}
