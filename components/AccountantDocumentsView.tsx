"use client";

import { useEffect, useRef, useState } from "react";
import DeadlineTimerPreview from "@/components/DeadlineTimerPreview";
import type { DocumentTypeOption } from "@/lib/document-types";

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
  client_id: string;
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
  signed_url?: string;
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
  clientId: string | null;
};

const maximumUploadSize = 25 * 1024 * 1024;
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

function formatDeadline24h(isoValue: string) {
  const date = new Date(isoValue);
  if (Number.isNaN(date.getTime())) return "";
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const parts = new Intl.DateTimeFormat(undefined, {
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
  const utcOffset = offset === "GMT" ? "UTC+0" : offset.replace(/^GMT/u, "UTC");
  return `${part("day")} ${part("month")} ${part("year")}, ${part("hour")}:${part("minute")} (${utcOffset})`;
}

function AccountantDeadlineTracker({
  request,
  accountantName,
  onClose,
}: {
  request: ConnectedClientRequest;
  accountantName: string;
  onClose: () => void;
}) {
  const deadlineAt = Date.parse(request.deadline_at ?? "");
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const intervalId = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(intervalId);
  }, []);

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
        <div className="modal-heading accountant-deadline-heading">
          <div>
            <span aria-hidden="true" className="modal-icon">
              <svg fill="none" height="22" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="22">
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7v5l3 2" />
              </svg>
            </span>
            <h2 id="accountant-deadline-title">Submission deadline</h2>
            <p>{accountantName || "Accountant"}</p>
          </div>
          <button
            aria-label="Close submission deadline tracker"
            className="icon-button deadline-modal-close-button"
            onClick={onClose}
            type="button"
          >
            <svg aria-hidden="true" fill="none" height="18" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="18">
              <path d="m18 6-12 12M6 6l12 12" />
            </svg>
          </button>
        </div>
        <DeadlineTimerPreview
          deadlineAt={deadlineAt}
          endText={`Ends on ${formatDeadline24h(request.deadline_at ?? "")}`}
          now={now}
          onClose={onClose}
          t={(text) => text}
        />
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
  clientRequests,
  sharedDocumentRequests = [],
  clientDocuments,
  accountantDocuments,
  accountantName,
  documentTypes,
  selectedDocumentType,
  onSelectDocumentType,
  loading = false,
  onUploadFile,
  onDeleteAccountantDocument,
  focusFileId,
}: {
  clientRequests: ConnectedClientRequest[];
  sharedDocumentRequests?: SharedDocumentRequest[];
  clientDocuments: ConnectedClientDocument[];
  accountantDocuments: ConnectedAccountantDocument[];
  accountantName: string;
  documentTypes: DocumentTypeOption[];
  selectedDocumentType: string;
  onSelectDocumentType: (value: string) => void;
  loading?: boolean;
  onUploadFile: (file: File, documentType: string, clientId: string | null) => Promise<void>;
  onDeleteAccountantDocument: (id: string) => Promise<void>;
  focusFileId?: string | null;
}) {
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null);
  const [queuedFiles, setQueuedFiles] = useState<QueuedUploadFile[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submittedNotice, setSubmittedNotice] = useState("");
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [localError, setLocalError] = useState("");
  const [selectedDeadlineRequest, setSelectedDeadlineRequest] = useState<ConnectedClientRequest | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const typeLabelByValue = new Map(documentTypes.map((type) => [type.value, type.label]));
  const requestedTypes = documentTypes.filter((type) =>
    sharedDocumentRequests.some((request) => request.document_type === type.value)
  );
  const selectedRequest = clientRequests.find((request) => request.id === selectedRequestId) ?? null;
  const deadlineRequests = clientRequests.filter((request) =>
    request.deadline_at !== null && Number.isFinite(Date.parse(request.deadline_at))
  );

  function addFilesToQueue(fileList: FileList | File[]) {
    if (requestedTypes.length === 0) return;
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;

    const accepted: QueuedUploadFile[] = [];
    const errors: string[] = [];
    for (const file of incoming) {
      if (file.size < 1 || file.size > maximumUploadSize) {
        errors.push(`${file.name} exceeds the 25 MB limit.`);
        continue;
      }
      if (!allowedMimeTypes.has(file.type.toLowerCase())) {
        errors.push(`${file.name} is not a supported format (PDF, JPEG, or PNG).`);
        continue;
      }
      accepted.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        file,
        documentType: selectedDocumentType,
        clientId: null,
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
        await onUploadFile(item.file, item.documentType, item.clientId);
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

  function handleSelectRequest(request: ConnectedClientRequest) {
    const nextSelected = selectedRequestId === request.id ? null : request.id;
    setSelectedRequestId(nextSelected);
    if (nextSelected) {
      const matchingType = requestedTypes.find(
        (type) => type.label.toLowerCase() === request.document_set.trim().toLowerCase()
          || type.value === request.document_set.trim().toLowerCase(),
      );
      if (matchingType) onSelectDocumentType(matchingType.value);
    }
  }

  const matchedAccountantDocIds = new Set<string>();
  const sharedRequests = sharedDocumentRequests
    .filter((request) => requestedTypes.some((type) => type.value === request.document_type))
    .map((request) => ({
      id: request.id,
      name: "Workspace",
      company_name: "",
      document_set: request.label,
      requests: 1,
      deadline_at: null,
    }));
  const requestRows = sharedRequests.map((request) => {
    const reqClientDocs = clientDocuments.filter((doc) => doc.client_id === request.id);
    const reqAccountantDocs = accountantDocuments.filter((doc) => {
      if (doc.client_id) return doc.client_id === request.id;
      const docTypeLabel = typeLabelByValue.get(doc.document_type)?.toLowerCase() ?? "";
      return docTypeLabel === request.document_set.trim().toLowerCase();
    });
    for (const doc of reqAccountantDocs) matchedAccountantDocIds.add(doc.id);
    return {
      request,
      clientDocs: reqClientDocs,
      accountantDocs: reqAccountantDocs,
      hasUploads: reqClientDocs.length > 0 || reqAccountantDocs.length > 0,
    };
  });

  const unlinkedAccountantDocs = accountantDocuments.filter((doc) => !matchedAccountantDocIds.has(doc.id));

  return (
    <section aria-labelledby="upload-requested-documents-heading" className="accountant-upload-shell">
      <div className="accountant-upload-header">
        <h2 id="upload-requested-documents-heading">Upload Requested Documents</h2>
        <p>Select a document category, then upload your files.</p>
      </div>

      {!loading && deadlineRequests.length > 0 && (
        <div aria-label="Submission deadline actions" className="accountant-deadline-actions">
          {deadlineRequests.map((request, index) => (
            <button
              aria-label={`View submission deadline ${index + 1}`}
              className="client-deadline-button"
              key={request.id}
              onClick={() => setSelectedDeadlineRequest(request)}
              type="button"
            >
              <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="14">
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7v5l3 2" />
              </svg>
              Deadline
            </button>
          ))}
        </div>
      )}

      <div className="accountant-upload-grid">
        <section aria-labelledby="requested-documents-list-heading" className="accountant-requested-card">
          <h3 id="requested-documents-list-heading">Requested Documents</h3>

          {loading ? (
            <p className="accountant-requested-empty" role="status">Loading workspace requests…</p>
          ) : requestRows.length > 0 ? (
            <div className="accountant-requested-list">
              {requestRows.map(({ request, clientDocs, accountantDocs, hasUploads }) => {
                const isSelected = selectedRequestId === request.id;
                return (
                  <div
                    className={`accountant-requested-item${isSelected ? " selected" : ""}`}
                    key={request.id}
                  >
                    <button
                      aria-pressed={isSelected}
                      className="accountant-requested-row"
                      onClick={() => handleSelectRequest(request)}
                      type="button"
                    >
                      <span className="accountant-requested-icon">
                        <RequestCategoryIcon label={request.document_set} />
                      </span>
                      <span className="accountant-requested-copy">
                        <strong>{request.document_set}</strong>
                        <small>
                          {request.name} · {request.company_name} · PDF, JPEG or PNG
                        </small>
                        {request.deadline_at && (
                          <small className="accountant-requested-deadline">
                            Due: {formatDeadline24h(request.deadline_at)}
                          </small>
                        )}
                      </span>
                      <span className={`accountant-requested-status${hasUploads ? " uploaded" : " pending"}`}>
                        {hasUploads ? (
                          <>
                            <svg aria-hidden="true" fill="none" height="12" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.4" viewBox="0 0 24 24" width="12">
                              <polyline points="20 6 9 17 4 12" />
                            </svg>
                            Uploaded
                          </>
                        ) : (
                          <>
                            <svg aria-hidden="true" fill="none" height="12" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.1" viewBox="0 0 24 24" width="12">
                              <circle cx="12" cy="12" r="9" />
                              <path d="M12 7v5l3 2" />
                            </svg>
                            Pending
                          </>
                        )}
                      </span>
                    </button>

                    {(accountantDocs.length > 0 || clientDocs.length > 0) && (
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
                        {clientDocs.map((doc) => (
                          <div className="accountant-uploaded-chip" key={`client-${doc.id}`}>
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
              <strong>No requested documents yet</strong>
              <span>Requests added by your manager in Clients will appear here.</span>
            </div>
          )}

          {unlinkedAccountantDocs.length > 0 && (
            <div className="accountant-other-uploads">
              <h4>Submitted Documents</h4>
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
          <label className="accountant-upload-type-label" htmlFor="accountant-document-type">
            Document Type
          </label>
          <select
            className="accountant-upload-type-select"
            disabled={requestedTypes.length === 0}
            id="accountant-document-type"
            onChange={(event) => onSelectDocumentType(event.target.value)}
            value={requestedTypes.some((type) => type.value === selectedDocumentType) ? selectedDocumentType : ""}
          >
            {requestedTypes.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
            {requestedTypes.length === 0 && <option value="">No document types requested</option>}
          </select>

          <div
            className={`accountant-upload-dropzone${dragActive ? " drag-active" : ""}${requestedTypes.length === 0 ? " disabled" : ""}`}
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
            <strong>{requestedTypes.length === 0 ? "No documents requested yet" : "Drag and drop your files here"}</strong>
            <span>
              {requestedTypes.length === 0
                ? "Your manager's requested document types will appear here."
                : "Or browse your device to upload multiple files."}
            </span>
            <label className="accountant-upload-choose-btn">
              <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="15">
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
              </svg>
              Choose Files
              <input
                accept=".pdf,.png,.jpg,.jpeg,.webp,.heic,.csv,.xls,.xlsx,.doc,.docx,application/pdf,image/jpeg,image/png"
                disabled={requestedTypes.length === 0}
                multiple
                onChange={(event) => {
                  if (event.currentTarget.files) addFilesToQueue(event.currentTarget.files);
                  event.currentTarget.value = "";
                }}
                ref={fileInputRef}
                type="file"
              />
            </label>
            <small>PDF, JPEG, PNG • Max 25 MB per file</small>
          </div>

          <div className="accountant-upload-info">
            <span aria-hidden="true" className="accountant-upload-info-dot">i</span>
            <span>
              {requestedTypes.length === 0
                ? "You can upload documents after your manager requests a document type."
                : selectedRequest
                ? `Files will be assigned to ${selectedRequest.name} (${selectedRequest.document_set}) under ${typeLabelByValue.get(selectedDocumentType) ?? selectedDocumentType}.`
                : "Files will be automatically assigned to the selected document type."}
            </span>
            {selectedRequest && (
              <button className="accountant-upload-clear-link" onClick={() => setSelectedRequestId(null)} type="button">
                Clear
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

          {localError && <p className="accountant-document-feedback error" role="alert">{localError}</p>}
          {submittedNotice && <p className="accountant-document-feedback" role="status">{submittedNotice}</p>}

          <button
            className="accountant-upload-submit-btn"
            disabled={requestedTypes.length === 0 || submitting || queuedFiles.length === 0}
            onClick={() => void handleSubmitDocuments()}
            type="button"
          >
            {submitting
              ? "Submitting Documents…"
              : queuedFiles.length > 0
                ? `Submit Documents (${queuedFiles.length})`
                : "Submit Documents"}
          </button>
        </section>
      </div>
      {selectedDeadlineRequest && (
        <AccountantDeadlineTracker
          accountantName={accountantName}
          onClose={() => setSelectedDeadlineRequest(null)}
          request={selectedDeadlineRequest}
        />
      )}
    </section>
  );
}
