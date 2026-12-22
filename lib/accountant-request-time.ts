export type AccountantRequestStatus = "pending" | "submitted" | "cancelled";

export type AccountantRequestTiming = {
  displayStatus: "Pending" | "Submitted" | "Overdue" | "Cancelled";
  timerText: string;
};

function formatDuration(totalSeconds: number) {
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const clock = [hours, minutes, seconds].map((part) => String(part).padStart(2, "0")).join(":");
  return days > 0 ? `${days}d ${clock}` : clock;
}

export function getAccountantRequestTiming(
  status: AccountantRequestStatus,
  deadlineAt: string | null,
  now: number,
  submittedAt?: string | null,
): AccountantRequestTiming {
  if (status === "submitted") {
    const submittedMs = submittedAt ? Date.parse(submittedAt) : Number.NaN;
    if (Number.isFinite(submittedMs)) {
      const formatted = new Intl.DateTimeFormat(undefined, {
        dateStyle: "short",
        timeStyle: "short",
      }).format(new Date(submittedMs));
      return { displayStatus: "Submitted", timerText: `Timer stopped · ${formatted}` };
    }
    return { displayStatus: "Submitted", timerText: "Timer stopped" };
  }
  if (status === "cancelled") return { displayStatus: "Cancelled", timerText: "Timer stopped" };
  if (!deadlineAt) return { displayStatus: "Pending", timerText: "No deadline" };

  const deadline = Date.parse(deadlineAt);
  if (!Number.isFinite(deadline)) return { displayStatus: "Pending", timerText: "No valid deadline" };
  const overdue = deadline <= now;
  const duration = formatDuration(Math.floor(Math.abs(deadline - now) / 1000));
  return {
    displayStatus: overdue ? "Overdue" : "Pending",
    timerText: overdue ? `+${duration} overdue` : `${duration} remaining`,
  };
}
