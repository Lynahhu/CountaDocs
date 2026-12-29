type WorkspaceNotificationSignal = {
  title: string;
  body?: string;
  message?: string;
  type?: string;
};

export function getWorkspaceSoundPreferenceKey(role: "manager" | "accountant") {
  return role === "accountant"
    ? "countadocs-accountant-workspace-sound-enabled"
    : "countadocs-workspace-sound-enabled";
}

export function isOverdueWorkspaceNotification(notification: WorkspaceNotificationSignal) {
  const title = (notification.title || "").trim();
  const text = `${title} ${notification.body || ""} ${notification.message || ""}`;
  return /^overdue(?:\s|:)/i.test(title)
    || notification.type === "submission_deadline_due"
    || /\bsubmission deadline reached\b/i.test(title)
    || /\b(?:were due on|past due|overdue)\b/i.test(text)
    || /\b(?:submission )?deadline\b.{0,60}\b(?:has arrived|was reached|has passed|is missed)\b/i.test(text);
}
