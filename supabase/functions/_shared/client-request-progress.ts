const requiredDocumentCounts: Record<string, number> = {
  "Monthly bookkeeping": 8,
  "Year-end tax preparation": 12,
  "Monthly payroll": 5,
  "New client onboarding": 7,
};

export function getRequiredDocumentCount(requestName: string) {
  return requiredDocumentCounts[requestName.trim()] ?? 1;
}

export function formatNudgeDeadline(deadlineAt: string) {
  const timestamp = Date.parse(deadlineAt);
  if (!Number.isFinite(timestamp)) return null;
  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(timestamp).replace(", ", ",\u00a0");
}

export function getClientRequestNudgeMessage({
  requestName,
  uploadedCount,
  requiredCount,
  deadlineAt,
  now = Date.now(),
}: {
  requestName: string;
  uploadedCount: number;
  requiredCount: number;
  deadlineAt: string | null;
  now?: number;
}) {
  const required = Math.max(1, Math.floor(requiredCount));
  const uploaded = Math.max(0, Math.min(required, Math.floor(uploadedCount)));
  const remaining = required - uploaded;
  if (remaining === 0) return null;

  const deadlineTime = deadlineAt ? Date.parse(deadlineAt) : Number.NaN;
  const deadline = deadlineAt ? formatNudgeDeadline(deadlineAt) : null;
  if (deadline && Number.isFinite(deadlineTime) && deadlineTime <= now) {
    return `Action needed: Your documents for ${requestName} were due on ${deadline}. Please upload the remaining ${remaining} document(s).`;
  }
  if (uploaded === 0) {
    return `Please upload the requested documents for ${requestName}${deadline ? ` by ${deadline}` : ""}`;
  }
  return `Reminder: ${remaining} of ${required} documents are still missing for ${requestName}${deadline ? ` — due ${deadline}` : ""}`;
}
