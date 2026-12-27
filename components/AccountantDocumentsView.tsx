"use client";

import { useEffect, useRef, useState } from "react";
import DeadlineTimerPreview from "@/components/DeadlineTimerPreview";
import type { AccountantRequestStatus } from "@/lib/accountant-request-time";
import type { DocumentTypeOption } from "@/lib/document-types";
import { useLocale } from "@/lib/locale";
import type { Locale } from "@/lib/locale";
import { translate } from "@/lib/translations";

export type ConnectedClientRequest = {
  id: string;
  name: string;
  company_name: string;
  document_set: string;
  requests: number;
  deadline_at: string | null;
};

export type ConnectedClientDocument = {
  id: string;
  client_id: number;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  category: string;
  created_at: string;
  signed_url?: string;
};

export type ConnectedAccountantDocument = {
  id: string;
  document_type: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  created_at: string;
  client_id?: string | null;
  accountant_request_id?: string | null;
  signed_url?: string;
};

export type ConnectedAccountantRequest = {
  id: string;
  document_type: string;
  label: string;
  description: string | null;
  client_id: number | null;
  client_name: string | null;
  client_company_name: string | null;
  deadline_at: string | null;
  status: AccountantRequestStatus;
  submitted_at: string | null;
  created_at: string;
};

export type SharedDocumentRequest = {
  id: string;
  document_type: string;
  label: string;
  description: string | null;
  status: string;
  sort_order: number;
};

type QueuedUploadFile = {
  id: string;
  file: File;
  documentType: string;
  requestId: string;
};

const maximumUploadSize = 20 * 1024 * 1024;
const allowedMimeTypes = new Set([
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

function formatFileSize(size: number) {
  return size < 1024 * 1024
    ? `${Math.max(1, Math.round(size / 1024))} KB`
    : `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDeadline24h(
  isoValue: string,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  utcOffsetLabel?: string,
  locale?: string,
) {
  const date = new Date(isoValue);
  if (Number.isNaN(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat(locale, {
    timeZone,
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "shortOffset",
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((item) => item.type === type)?.value ?? "";
  const offset = part("timeZoneName");
  const utcOffset = utcOffsetLabel ?? (offset === "GMT" ? "UTC+0" : offset.replace(/^GMT/u, "UTC"));
  return `${part("day")} ${part("month")} ${part("year")}, ${part("hour")}:${part("minute")} (${utcOffset})`;
}

function AccountantDeadlineTracker({
  request,
  locale,
  onClose,
}: {
  request: ConnectedAccountantRequest;
  locale: Locale;
  onClose: () => void;
}) {
  const t = (text: string) => translate(locale, text);
  const localeTag = locale === "fr" ? "fr-DZ" : locale === "ar" ? "ar-DZ" : "en-DZ";
  const deadlineAt = Date.parse(request.deadline_at ?? "");
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (request.status === "submitted" || request.status === "cancelled") return;
    const intervalId = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(intervalId);
  }, [request.status]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  return (
    <div
      className="modal-backdrop deadline-countdown-backdrop accountant-deadline-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        aria-labelledby="accountant-deadline-title"
        aria-modal="true"
        className="accountant-deadline-dialog"
        role="dialog"
      >
        <DeadlineTimerPreview
          deadlineAt={deadlineAt}
          endText={`${t("Due")}: ${formatDeadline24h(request.deadline_at ?? "", "Africa/Algiers", "UTC+1", localeTag)}`}
          headingId="accountant-deadline-title"
          locale={locale}
          now={now}
          onClose={onClose}
          status={request.status}
          submittedAt={request.submitted_at}
          t={t}
          variant="accountantReadOnlyModal"
        />
        <div className="accountant-deadline-footer">
          <div className="accountant-deadline-footer-actions">
            <button className="cancel-button" onClick={onClose} type="button">{t("Close")}</button>
          </div>
        </div>
      </section>
    </div>
  );
}

function RequestCategoryIcon({ label }: { label: string }) {
  const lower = label.toLowerCase();
  const common = {
    width: 18,
    height: 18,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
  };
  if (lower.includes("bank")) {
    return <svg {...common}><path d="M3 21h18M3 10h18M5 6l7-3 7 3M4 10v11M8 10v11M16 10v11M20 10v11" /></svg>;
  }
  if (lower.includes("payroll")) {
    return <svg {...common}><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" /></svg>;
  }
  if (lower.includes("tax")) {
    return <svg {...common}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6M9 15l6-6M9.5 9.5h.01M14.5 14.5h.01" /></svg>;
  }
  return (
    <svg {...common}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6M8 13h8M8 17h5" />
    </svg>
  );
}

export default function AccountantDocumentsView({
  accountantRequests,
  accountantDocuments,
  documentTypes,
  loading = false,
  requestSyncMessage,
  requestSyncWorkspaceOptions = [],
  onUploadFile,
  onDeleteAccountantDocument,
  focusFileId,
}: {
  accountantRequests: ConnectedAccountantRequest[];
  accountantDocuments: ConnectedAccountantDocument[];
  documentTypes: DocumentTypeOption[];
  loading?: boolean;
  requestSyncMessage?: string;
  requestSyncWorkspaceOptions?: Array<{ id: string; name: string }>;
  onUploadFile: (file: File, documentType: string, requestId: string) => Promise<void>;
  onDeleteAccountantDocument: (id: string) => Promise<void>;
  focusFileId?: string | null;
}) {
  const locale = useLocale();
  const t = (text: string) => translate(locale, text);
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null);
  const [selectedDocumentType, setSelectedDocumentType] = useState<string | null>(null);
  const [queuedFiles, setQueuedFiles] = useState<QueuedUploadFile[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submittedNotice, setSubmittedNotice] = useState("");
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [localError, setLocalError] = useState("");
  const [selectedDeadlineRequestId, setSelectedDeadlineRequestId] = useState<string | null>(null);
  const [selectionTouched, setSelectionTouched] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const typeLabelByValue = new Map(
    documentTypes
      .filter((type) =>
        type.value !== "other" && type.label.trim().toLocaleLowerCase() !== "other"
      )
      .map((type) => [type.value, type.label]),
  );
  const activeRequests = accountantRequests.filter((request) =>
    request.status !== "cancelled"
    && request.document_type !== "other"
    && request.label.trim().toLocaleLowerCase() !== "other"
  );
  const firstActiveRequest = activeRequests.reduce<ConnectedAccountantRequest | null>(
    (first, request) => !first || Date.parse(request.created_at) < Date.parse(first.created_at) ? request : first,
    null,
  );
  const documentTypeOptionsByValue = new Map(
    documentTypes
      .filter((type) =>
        type.value !== "other" && type.label.trim().toLocaleLowerCase() !== "other"
      )
      .map((type) => [type.value, type]),
  );
  for (const request of activeRequests) {
    if (!documentTypeOptionsByValue.has(request.document_type)) {
      documentTypeOptionsByValue.set(request.document_type, {
        value: request.document_type,
        label: request.label,
      });
    }
  }
  const documentTypeOptions = Array.from(documentTypeOptionsByValue.values());
  const selectedRequest = activeRequests.find((request) => request.id === selectedRequestId)
    ?? (!selectionTouched ? firstActiveRequest : null);
  const selectedDocumentTypeValue = selectedDocumentType ?? selectedRequest?.document_type ?? null;
  const displayedDocumentTypeValue = selectedDocumentTypeValue ?? documentTypeOptions[0]?.value ?? null;
  const selectedTypeRequests = activeRequests.filter((request) =>
    request.document_type === displayedDocumentTypeValue
  );
  const selectedDeadlineRequestData = activeRequests.find((request) => request.id === selectedDeadlineRequestId) ?? null;
  const selectedDeadlineDocuments = selectedDeadlineRequestData
    ? accountantDocuments.filter((document) =>
      document.accountant_request_id === selectedDeadlineRequestData.id
    )
    : [];
  const selectedRequestComplete = Boolean(
    selectedRequest
    && accountantDocuments.some((document) => document.accountant_request_id === selectedRequest.id),
  );
  const selectedDeadlineComplete = selectedDeadlineDocuments.length > 0;
  const completionDocument = selectedDeadlineComplete
    ? selectedDeadlineDocuments
      .slice()
      .sort((left, right) => Date.parse(left.created_at) - Date.parse(right.created_at))[0]
    : null;
  const selectedDeadlineRequest = selectedDeadlineRequestData
    ? {
      ...selectedDeadlineRequestData,
      status: selectedDeadlineComplete ? "submitted" as const : "pending" as const,
      submitted_at: selectedDeadlineComplete
        ? selectedDeadlineRequestData.submitted_at ?? completionDocument?.created_at ?? null
        : null,
    }
    : null;
  const requestsWithDeadline = activeRequests.filter((request) =>
    request.deadline_at !== null && Number.isFinite(Date.parse(request.deadline_at))
  );
  const selectedRequestWithDeadline = selectedRequest?.deadline_at
    && Number.isFinite(Date.parse(selectedRequest.deadline_at))
    ? selectedRequest
    : null;
  const headerTrackerRequest = selectedRequestWithDeadline
    ?? (requestsWithDeadline.length === 1 ? requestsWithDeadline[0] : null);

  function addFilesToQueue(fileList: FileList | File[]) {
    if (activeRequests.length === 0) return;
    if (!selectedRequest) {
      setLocalError("Select a requested document type before adding files.");
      return;
    }
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;

    const accepted: QueuedUploadFile[] = [];
    const errors: string[] = [];
    for (const file of incoming) {
      if (file.size < 1 || file.size > maximumUploadSize) {
        errors.push(`${file.name} exceeds the 20 MB limit.`);
        continue;
      }
      if (!allowedMimeTypes.has(file.type.toLowerCase())) {
        errors.push(`${file.name} is not a supported format (PDF, JPEG, or PNG).`);
        continue;
      }
      accepted.push({
        id: crypto.randomUUID(),
        file,
        documentType: selectedRequest.document_type,
        requestId: selectedRequest.id,
      });
    }
    setLocalError(errors[0] ?? "");
    if (accepted.length > 0) {
      setQueuedFiles((current) => [...current, ...accepted]);
    }
  }

  async function handleSubmitDocuments() {
    if (queuedFiles.length === 0 || submitting) return;
    setSubmitting(true);
    setLocalError("");
    setSubmittedNotice("");
    const remaining: QueuedUploadFile[] = [];
    let firstError = "";

    for (const item of queuedFiles) {
      try {
        await onUploadFile(item.file, item.documentType, item.requestId);
      } catch (uploadError: unknown) {
        remaining.push(item);
        if (!firstError) {
          firstError = uploadError instanceof Error ? uploadError.message : "Could not upload one or more files.";
        }
      }
    }

    setQueuedFiles(remaining);
    if (firstError) {
      setLocalError(firstError);
    } else {
      setSubmittedNotice("Documents submitted successfully.");
    }
    setSubmitting(false);
  }

  async function handleDeleteUploaded(id: string) {
    if (deletingId) return;
    setDeletingId(id);
    setLocalError("");
    try {
      await onDeleteAccountantDocument(id);
    } catch (deleteError: unknown) {
      setLocalError(deleteError instanceof Error ? deleteError.message : "Could not remove this document.");
    } finally {
      setDeletingId(null);
    }
  }

  function handleSelectRequest(request: ConnectedAccountantRequest) {
    if (request.status === "cancelled") return;
    setSelectionTouched(true);
    setSelectedRequestId(request.id);
    setSelectedDocumentType(request.document_type);
  }

  function handleSelectDocumentType(documentType: string) {
    setSelectionTouched(true);
    setSelectedDocumentType(documentType || null);
    const matchingRequests = activeRequests.filter((request) => request.document_type === documentType);
    setSelectedRequestId(matchingRequests.length === 1 ? matchingRequests[0].id : null);
  }

  const matchedAccountantDocIds = new Set<string>();
  const requestRows = activeRequests.map((request) => {
    const reqAccountantDocs = accountantDocuments.filter((doc) => {
      return doc.accountant_request_id === request.id;
    });
    for (const doc of reqAccountantDocs) matchedAccountantDocIds.add(doc.id);
    return {
      request,
      accountantDocs: reqAccountantDocs,
    };
  });

  const unlinkedAccountantDocs = accountantDocuments.filter((doc) => !matchedAccountantDocIds.has(doc.id));

  return (
    <section aria-labelledby="upload-requested-documents-heading" className="accountant-upload-shell">
      <div className="accountant-upload-header">
        <div className="accountant-upload-heading-copy">
          <h2 id="upload-requested-documents-heading">{t("Upload Requested Documents")}</h2>
          <p>{t("Select a requested document type, then upload your files to its matching request.")}</p>
        </div>
      </div>

      <div className="accountant-upload-grid">
        <section aria-labelledby="requested-documents-list-heading" className="accountant-requested-card">
          <h3
            className="accountant-requested-card-header accountant-requested-row-bar"
            id="requested-documents-list-heading"
            style={{ justifyContent: "space-between" }}
          >
            <span>{t("Requested Documents")}</span>
            {headerTrackerRequest && (
              <button
              aria-label={`${t("View deadline for")} ${t(headerTrackerRequest.label)}`}
                className="client-deadline-button"
                onClick={() => setSelectedDeadlineRequestId(headerTrackerRequest.id)}
                type="button"
              >
              <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="15">
                  <circle cx="12" cy="12" r="9" />
                  <path d="M12 7v5l3 2" />
                </svg>
              {t("Deadline")}
              </button>
            )}
          </h3>

          {loading ? (
            <p className="accountant-requested-empty" role="status">{t("Loading workspace requests…")}</p>
          ) : requestRows.length > 0 ? (
            <div className="accountant-requested-list">
              {requestRows.map(({ request, accountantDocs }) => {
                const isSelected = selectedRequest?.id === request.id;
                const isComplete = accountantDocs.length > 0;
                const rowStatus = t(isComplete ? "Complete" : "Pending upload");
                const statusClass = isComplete ? "uploaded" : "pending";
                return (
                  <div
                    className={`accountant-requested-item${isSelected ? " selected" : ""}`}
                    key={request.id}
                  >
                    <div className="accountant-requested-row-bar">
                      <button
                        aria-pressed={isSelected}
                        className="accountant-requested-row"
                        onClick={() => handleSelectRequest(request)}
                        disabled={request.status === "cancelled"}
                        type="button"
                      >
                        <span className="accountant-requested-icon">
                          <RequestCategoryIcon label={request.label} />
                        </span>
                        <span className="accountant-requested-copy">
                          <strong>{request.label}</strong>
                        </span>
                      </button>
                      <span
                        aria-label={rowStatus}
                        className={`accountant-requested-status ${statusClass}`}
                        role="img"
                        title={rowStatus}
                      >
                        {isComplete ? (
                          <svg aria-hidden="true" fill="none" height="12" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.4" viewBox="0 0 24 24" width="12">
                            <polyline points="20 6 9 17 4 12" />
                          </svg>
                        ) : (
                          <svg aria-hidden="true" fill="none" height="12" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="12">
                            <circle cx="12" cy="12" r="9" />
                            <path d="M12 7v5l3 2" />
                          </svg>
                        )}
                      </span>
                    </div>

                    {accountantDocs.length > 0 && (
                      <div className="accountant-requested-files">
                        {accountantDocs.map((doc) => (
                          <div
                            className={`accountant-uploaded-chip${focusFileId === doc.id ? " focused" : ""}`}
                            id={`accountant-document-${doc.id}`}
                            key={doc.id}
                          >
                            <span aria-hidden="true" className="accountant-uploaded-chip-icon">
                              <svg fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="14">
                                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                                <path d="M14 2v6h6" />
                              </svg>
                            </span>
                            {doc.signed_url ? (
                              <a className="accountant-uploaded-chip-name" href={doc.signed_url} rel="noreferrer" target="_blank">
                                {doc.file_name}
                              </a>
                            ) : (
                              <span className="accountant-uploaded-chip-name">{doc.file_name}</span>
                            )}
                            <span className="accountant-uploaded-chip-size">{formatFileSize(doc.size_bytes)}</span>
                            <button
                              aria-label={`${t("Remove")} ${doc.file_name}`}
                              className="accountant-uploaded-chip-remove"
                              disabled={deletingId === doc.id}
                              onClick={() => void handleDeleteUploaded(doc.id)}
                              title={doc.accountant_request_id ? "Remove this file and allow a replacement" : undefined}
                              type="button"
                            >
                              ×
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="accountant-requested-empty">
              <strong>{t("No requested documents yet")}</strong>
              <span>{requestSyncMessage ? t(requestSyncMessage) : t("Requests assigned to your account will appear here.")}</span>
              {requestSyncWorkspaceOptions.map((workspace) => (
                <a
                  className="accountant-requested-workspace-link"
                  href={`/accountant?workspaceId=${encodeURIComponent(workspace.id)}&view=documents`}
                  key={workspace.id}
                >
                  {t("Open")} {workspace.name}
                </a>
              ))}
            </div>
          )}

          {unlinkedAccountantDocs.length > 0 && (
            <div className="accountant-other-uploads">
              <h4>{t("Submitted Documents")}</h4>
              <div className="accountant-requested-files">
                {unlinkedAccountantDocs.map((doc) => (
                  <div
                    className={`accountant-uploaded-chip${focusFileId === doc.id ? " focused" : ""}`}
                    id={`accountant-document-${doc.id}`}
                    key={doc.id}
                  >
                    <span aria-hidden="true" className="accountant-uploaded-chip-icon">
                      <svg fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="14">
                        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                        <path d="M14 2v6h6" />
                      </svg>
                    </span>
                    {doc.signed_url ? (
                      <a className="accountant-uploaded-chip-name" href={doc.signed_url} rel="noreferrer" target="_blank">
                        {doc.file_name}
                      </a>
                    ) : (
                      <span className="accountant-uploaded-chip-name">{doc.file_name}</span>
                    )}
                    <span className="accountant-uploaded-chip-size">
                      {typeLabelByValue.get(doc.document_type) ?? doc.document_type} · {formatFileSize(doc.size_bytes)}
                    </span>
                    <button
                      aria-label={`Remove ${doc.file_name}`}
                      className="accountant-uploaded-chip-remove"
                      disabled={deletingId === doc.id}
                      onClick={() => void handleDeleteUploaded(doc.id)}
                      type="button"
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>

        <section className="accountant-upload-controls">
          <label className="accountant-upload-type-label" htmlFor="accountant-document-request">
            {t("Document Type")}
          </label>
          <select
            className="accountant-upload-type-select"
            disabled={loading || documentTypeOptions.length === 0}
            id="accountant-document-request"
            onChange={(event) => handleSelectDocumentType(event.target.value)}
            value={displayedDocumentTypeValue ?? ""}
          >
            {documentTypeOptions.map((type) => {
              const label = selectedRequest?.document_type === type.value
                ? selectedRequest.label
                : type.label;
              return (
                <option key={type.value} value={type.value}>
                  {label}
                </option>
              );
            })}
          </select>

          <div
            className={`accountant-upload-dropzone${dragActive ? " drag-active" : ""}${!selectedRequest ? " disabled" : ""}`}
            onDragLeave={() => setDragActive(false)}
            onDragOver={(event) => {
              event.preventDefault();
              setDragActive(true);
            }}
            onDrop={(event) => {
              event.preventDefault();
              setDragActive(false);
              addFilesToQueue(event.dataTransfer.files);
            }}
          >
            <svg aria-hidden="true" className="accountant-upload-cloud" fill="none" height="44" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.9" viewBox="0 0 24 24" width="44">
              <path d="M12 16V8m0 0-3 3m3-3 3 3" />
              <path d="M20 16.5a4.5 4.5 0 0 0-3.5-4.39 6 6 0 1 0-11.5 1.89A3.5 3.5 0 0 0 5.5 21H16a4 4 0 0 0 4-4.5Z" />
            </svg>
            <strong>{t(activeRequests.length === 0
              ? "No documents requested yet"
                : "Drag and drop your files here")}</strong>
            <span>
              {activeRequests.length === 0
                ? t("Your manager's requests will appear here.")
                : selectedRequestComplete
                    ? t("This request is complete. You can still add files.")
                : !selectedRequest
                  ? selectedDocumentTypeValue && selectedTypeRequests.length === 0
                    ? t("This type is in the Manager's workspace list, but has not been requested for your account yet.")
                    : selectedDocumentTypeValue
                      ? t("Select the exact matching request in the list before adding files.")
                      : t("Choose a request from the list before adding files.")
                  : t("Or browse your device to upload a file.")}
            </span>
            <label className="accountant-upload-choose-btn">
              <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="15">
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
              </svg>
              {t("Choose Files")}
              <input
                accept=".pdf,.png,.jpg,.jpeg,.webp,.heic,.csv,.xls,.xlsx,.doc,.docx,application/pdf,image/jpeg,image/png"
                disabled={!selectedRequest}
                multiple
                onChange={(event) => {
                  if (event.currentTarget.files) addFilesToQueue(event.currentTarget.files);
                  event.currentTarget.value = "";
                }}
                ref={fileInputRef}
                type="file"
              />
            </label>
            <small>{t("PDF, JPEG, PNG • Max 20 MB per file")}</small>
          </div>

          <div className="accountant-upload-info">
            <span aria-hidden="true" className="accountant-upload-info-dot">i</span>
            <span>
              {!selectedRequest
                  ? selectedTypeRequests.length === 0
                    ? "The Manager must create a request for this type before you can upload it."
                    : "Choose the exact matching request from the list before uploading."
                : selectedRequestComplete
                  ? t("Additional files are allowed for this request.")
                : `${t("Files will be attached to")} ${t(selectedRequest.label)}${selectedRequest.client_name ? ` ${t("for")} ${selectedRequest.client_name}` : ""} (${t(typeLabelByValue.get(selectedRequest.document_type) ?? selectedRequest.document_type)}).`}
            </span>
            {(selectedRequest || selectedDocumentType) && (
              <button
                className="accountant-upload-clear-link"
                onClick={() => {
                  setSelectionTouched(true);
                  setSelectedRequestId(null);
                  setSelectedDocumentType(null);
                }}
                type="button"
              >
                {t("Clear")}
              </button>
            )}
          </div>

          {queuedFiles.length > 0 && (
            <div className="accountant-upload-queue">
              {queuedFiles.map((item) => (
                <div className="accountant-uploaded-chip" key={item.id}>
                  <span className="accountant-uploaded-chip-name">{item.file.name}</span>
                  <span className="accountant-uploaded-chip-size">{formatFileSize(item.file.size)}</span>
                  <button
                    aria-label={`Remove ${item.file.name}`}
                    className="accountant-uploaded-chip-remove"
                    disabled={submitting}
                    onClick={() => setQueuedFiles((current) => current.filter((entry) => entry.id !== item.id))}
                    type="button"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          {localError && <p className="accountant-document-feedback error" role="alert">{t(localError)}</p>}
          {submittedNotice && <p className="accountant-document-feedback" role="status">{t(submittedNotice)}</p>}

          <button
            className="accountant-upload-submit-btn"
            disabled={!selectedRequest || submitting || queuedFiles.length === 0}
            onClick={() => void handleSubmitDocuments()}
            type="button"
          >
            {submitting ? t("Submitting Documents…") : t("Submit Documents")}
          </button>
        </section>
      </div>
      {selectedDeadlineRequest && (
        <AccountantDeadlineTracker
          locale={locale}
          onClose={() => setSelectedDeadlineRequestId(null)}
          request={selectedDeadlineRequest}
        />
      )}
    </section>
  );
}
