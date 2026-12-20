"use client";

export default function DeadlineTimerPreview({
  deadlineAt,
  now,
  endText,
  t,
  onClose,
  variant = "preview",
  headingId,
}: {
  deadlineAt: number;
  now: number;
  endText: string;
  t: (text: string) => string;
  onClose: () => void;
  variant?: "preview" | "accountantModal";
  headingId?: string;
}) {
  const isOverdue = deadlineAt <= now;
  const totalSeconds = Math.floor(Math.abs(deadlineAt - now) / 1000);
  const hours = String(Math.floor(totalSeconds / 3600)).padStart(2, "0");
  const minutes = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, "0");
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  const days = String(Math.floor(totalSeconds / 86_400)).padStart(2, "0");
  const progressPercent = isOverdue ? 0 : Math.min(100, Math.round((totalSeconds / 86_400) * 100));
  const ringCircumference = 2 * Math.PI * 34;
  const ringAngle = (progressPercent / 100) * 2 * Math.PI;
  const ringKnobX = 42 + 34 * Math.cos(ringAngle);
  const ringKnobY = 42 + 34 * Math.sin(ringAngle);
  const isAccountantModal = variant === "accountantModal";

  return (
    <aside
      aria-label={t("Deadline Tracker")}
      className={`deadline-timer-preview${isOverdue ? " overdue" : ""}${isAccountantModal ? " deadline-timer-preview-accountant-modal" : ""}`}
    >
      <div className="deadline-timer-preview-heading">
        <h3 id={headingId}>{t("Deadline Tracker")}</h3>
        <button aria-label={t("Close countdown")} className="icon-button" onClick={onClose} type="button">
          <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="14">
            <path d="m18 6-12 12M6 6l12 12" />
          </svg>
        </button>
      </div>
      <p className="deadline-timer-help">{t("The countdown automatically switches to overdue tracking when the deadline passes.")}</p>
      <div className="deadline-timer-card">
        <div className="deadline-timer-main">
          <span className="deadline-timer-status">{t(isOverdue ? "Overdue" : "On time")}</span>
          <span className="deadline-timer-label">{t(isOverdue ? "Time overdue" : "Time remaining")}</span>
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
              {hours}:{minutes}:{seconds}
            </time>
          </div>
          <p className="deadline-timer-days">Days: <strong>{days}</strong></p>
        </div>
        <div aria-hidden="true" className="deadline-timer-progress-wrap">
          <div className="deadline-timer-progress-bar">
            <span style={{ width: `${progressPercent}%` }} />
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
          <span>{endText}</span>
        </p>
      </div>
    </aside>
  );
}
