"use client";

import type { AccountantRequestStatus } from "@/lib/accountant-request-time";

export default function DeadlineTimerPreview({
  deadlineAt,
  now,
  endText,
  t,
  onClose,
  variant = "preview",
  headingId,
  status = "pending",
  submittedAt = null,
}: {
  deadlineAt: number;
  now: number;
  endText: string;
  t: (text: string) => string;
  onClose: () => void;
  variant?: "preview" | "accountantModal" | "accountantReadOnlyModal";
  headingId?: string;
  status?: AccountantRequestStatus;
  submittedAt?: string | null;
}) {
  const isSubmitted = status === "submitted";
  const isCancelled = status === "cancelled";
  const submittedMs = submittedAt ? Date.parse(submittedAt) : Number.NaN;
  const referenceNow = isSubmitted && Number.isFinite(submittedMs) ? submittedMs : now;
  const isOverdue = !isSubmitted && !isCancelled && Number.isFinite(deadlineAt) && deadlineAt <= referenceNow;
  const totalSeconds = Number.isFinite(deadlineAt)
    ? Math.floor(Math.abs(deadlineAt - referenceNow) / 1000)
    : 0;
  const hours = String(Math.floor(totalSeconds / 3600)).padStart(2, "0");
  const minutes = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, "0");
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  const progressPercent = isSubmitted
    ? 100
    : isOverdue
      ? 0
      : Math.min(100, Math.round((totalSeconds / 86_400) * 100));
  const ringCircumference = 2 * Math.PI * 34;
  const ringAngle = (progressPercent / 100) * 2 * Math.PI;
  const ringKnobX = 42 + 34 * Math.cos(ringAngle);
  const ringKnobY = 42 + 34 * Math.sin(ringAngle);
  const isAccountantModal = variant === "accountantModal" || variant === "accountantReadOnlyModal";
  const isReadOnlyAccountantModal = variant === "accountantReadOnlyModal";

  const statusText = isSubmitted
    ? "Submitted"
    : isCancelled
      ? "Cancelled"
      : isOverdue
        ? "Overdue"
        : "On time";
  const labelText = isSubmitted
    ? "Timer stopped"
    : isCancelled
      ? "Request cancelled"
      : isOverdue
        ? "Time overdue"
        : "Time remaining";
  const footerText = isReadOnlyAccountantModal
    ? endText
    : isSubmitted && Number.isFinite(submittedMs)
    ? `Submitted on ${new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", hourCycle: "h23" }).format(new Date(submittedMs))}`
    : endText;

  return (
    <aside
      aria-label={t("Deadline Tracker")}
      className={`deadline-timer-preview${isOverdue ? " overdue" : ""}${isSubmitted ? " submitted" : ""}${isAccountantModal ? " deadline-timer-preview-accountant-modal" : ""}`}
    >
      <div className="deadline-timer-preview-heading">
        <h3 id={headingId}>{t("Deadline Tracker")}</h3>
        {!isReadOnlyAccountantModal && (
          <button aria-label={t("Close countdown")} className="icon-button" onClick={onClose} type="button">
            <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="14">
              <path d="m18 6-12 12M6 6l12 12" />
            </svg>
          </button>
        )}
      </div>
      <div className="deadline-timer-card">
        <div className="deadline-timer-main">
          <span className="deadline-timer-status">{t(statusText)}</span>
          <span className="deadline-timer-label">{t(labelText)}</span>
          <div aria-label={`${progressPercent}%`} className="deadline-timer-ring" role="img">
            <svg aria-hidden="true" viewBox="0 0 84 84">
              <circle className="deadline-timer-ring-track" cx="42" cy="42" r="34" />
              <circle
                className="deadline-timer-ring-progress"
                cx="42"
                cy="42"
                r="34"
                style={{
                  strokeDasharray: ringCircumference,
                  strokeDashoffset: ringCircumference * (1 - progressPercent / 100),
                }}
              />
              <circle className="deadline-timer-ring-knob" cx={ringKnobX} cy={ringKnobY} r="4.5" />
            </svg>
            <strong>{progressPercent}%</strong>
          </div>
          <div className="deadline-timer-clock">
            <time
              aria-label={`${hours} ${t("Hours")}, ${minutes} ${t("Minutes")}, ${seconds} ${t("Seconds")}`}
              className={`deadline-timer-digits deadline-timer-number${isOverdue ? " overdue" : ""}`}
              dateTime={`PT${hours}H${minutes}M${seconds}S`}
              dir="ltr"
            >
              {isOverdue ? "+" : ""}{hours}:{minutes}:{seconds}
            </time>
          </div>
        </div>
        <div aria-hidden="true" className="deadline-timer-progress-wrap">
          <div className="deadline-timer-progress-bar">
            <span style={{ width: `${isOverdue ? 100 : progressPercent}%` }} />
          </div>
          <span
            className="deadline-timer-progress-knob"
            style={{ left: `clamp(6px, ${progressPercent}%, calc(100% - 6px))` }}
          />
        </div>
        <p className="deadline-timer-end">
          {isAccountantModal ? (
            <svg aria-hidden="true" fill="none" height="16" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="16">
              <rect height="17" rx="2" width="18" x="3" y="5" />
              <path d="M16 3v4M8 3v4M3 11h18" />
            </svg>
          ) : (
            <svg aria-hidden="true" fill="none" height="13" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="13">
              <circle cx="12" cy="12" r="9" />
              <path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18" />
            </svg>
          )}
          <span>{footerText}</span>
        </p>
      </div>
      {!isReadOnlyAccountantModal && (
        <p className="deadline-timer-help">
          {isSubmitted
            ? t("Document submitted. Countdown and overdue tracking stopped automatically.")
            : t("The countdown automatically switches to overdue tracking when the deadline passes.")}
        </p>
      )}
    </aside>
  );
}
