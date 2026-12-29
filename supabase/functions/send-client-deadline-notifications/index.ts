/// <reference lib="deno.ns" />

import { createClient } from "npm:@supabase/supabase-js@2";
import { getRequiredDocumentCount } from "../_shared/client-request-progress.ts";
import { sendClientPush } from "../_shared/send-client-push.ts";

type DeadlineRow = {
  client_id: string;
  manager_id: string;
  deadline_at: string;
  deadline_timezone?: string | null;
  attempt_count: number;
  notification_id: string | null;
};

type NotificationCopy = {
  title: string;
  body: string;
  type: "submission_deadline_reminder" | "submission_deadline_due";
};

function jsonResponse(status: number, body: Record<string, unknown>) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function secretMatches(actual: string | null, expected: string | undefined) {
  if (!actual || !expected || actual.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < actual.length; index += 1) {
    difference |= actual.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return difference === 0;
}

function errorText(error: unknown) {
  return (error instanceof Error ? error.message : "The deadline notification could not be sent.")
    .replace(/\s+/g, " ")
    .slice(0, 500);
}

function normalizeTimeZone(timeZone: unknown): string {
  if (typeof timeZone !== "string") return "UTC";
  const trimmed = timeZone.trim();
  if (!trimmed) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return trimmed;
  } catch {
    return "UTC";
  }
}

function formatDeadlineDateAndTime24(isoDeadline: string, timeZone?: string | null) {
  const date = new Date(isoDeadline);
  const resolvedTimeZone = normalizeTimeZone(timeZone);
  const dateLabel = new Intl.DateTimeFormat("en-US", {
    timeZone: resolvedTimeZone,
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(date);
  const timeLabel = new Intl.DateTimeFormat("en-GB", {
    timeZone: resolvedTimeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
  return { dateLabel, timeLabel };
}

async function resolveClientTimeZone(
  admin: ReturnType<typeof createClient>,
  deadline: DeadlineRow,
): Promise<string> {
  if (deadline.deadline_timezone) return normalizeTimeZone(deadline.deadline_timezone);
  const { data, error } = await admin
    .from("clients")
    .select("deadline_timezone")
    .eq("id", deadline.client_id)
    .maybeSingle();
  if (error) return "UTC";
  return normalizeTimeZone((data as { deadline_timezone?: unknown } | null)?.deadline_timezone);
}

async function updateDeadlineColumns(
  admin: ReturnType<typeof createClient>,
  deadline: DeadlineRow,
  statusColumn: "deadline_notification_status" | "deadline_24h_reminder_status",
  values: Record<string, unknown>,
) {
  const { error } = await admin
    .from("clients")
    .update(values)
    .eq("id", deadline.client_id)
    .eq("deadline_at", deadline.deadline_at)
    .eq(statusColumn, "processing");
  if (error) throw new Error(`Could not update deadline ${deadline.client_id}: ${error.message}`);
}

async function deliverDeadlineBatch(
  admin: ReturnType<typeof createClient>,
  now: Date,
  deadlines: DeadlineRow[],
  kind: "reminder_24h" | "due",
) {
  const prefix = kind === "reminder_24h" ? "deadline_24h_reminder" : "deadline_notification";
  const statusColumn = `${prefix}_status` as "deadline_24h_reminder_status" | "deadline_notification_status";
  const claimedColumn = `${prefix}_claimed_at`;
  const nextAttemptColumn = `${prefix}_next_attempt_at`;
  const sentAtColumn = `${prefix}_sent_at`;
  const lastErrorColumn = `${prefix}_last_error`;
  const notificationIdColumn = `${prefix}_id`;

  let sentCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  for (const deadline of deadlines) {
    try {
      const { data: client, error: clientError } = await admin
        .from("clients")
        .select("document_set")
        .eq("id", deadline.client_id)
        .maybeSingle();
      if (clientError) throw new Error(`Could not load the client request: ${clientError.message}`);
      if (!client) throw new Error("Could not find the client request.");

      const { count: uploadedCount, error: documentError } = await admin
        .from("client_documents")
        .select("id", { count: "exact", head: true })
        .eq("client_id", deadline.client_id);
      if (documentError) throw new Error(`Could not check submitted documents: ${documentError.message}`);

      if ((uploadedCount ?? 0) >= getRequiredDocumentCount(client.document_set)) {
        await updateDeadlineColumns(admin, deadline, statusColumn, {
          [statusColumn]: "skipped",
          [claimedColumn]: null,
          [nextAttemptColumn]: null,
          [lastErrorColumn]: null,
        });
        skippedCount += 1;
        continue;
      }

      const timeZone = await resolveClientTimeZone(admin, deadline);
      const { dateLabel, timeLabel } = formatDeadlineDateAndTime24(deadline.deadline_at, timeZone);
      const copy: NotificationCopy = kind === "reminder_24h"
        ? {
            title: "Submission Deadline in 24 Hours",
            body: `Reminder: your document submission deadline is in 24 hours. Please submit your required documents before ${dateLabel} at ${timeLabel}.`,
            type: "submission_deadline_reminder",
          }
        : {
            title: "Submission Deadline Reached",
            body: `Your document submission deadline (${dateLabel} at ${timeLabel}) has arrived. Please upload your requested documents.`,
            type: "submission_deadline_due",
          };

      let notificationId = deadline.notification_id;
      if (!notificationId) {
        const { data: notification, error: notificationError } = await admin
          .from("client_notifications")
          .insert({
            client_id: deadline.client_id,
            created_by: deadline.manager_id,
            title: copy.title,
            body: copy.body,
          })
          .select("id")
          .single();
        if (notificationError) throw new Error(`Could not create the client deadline notification: ${notificationError.message}`);
        notificationId = notification.id;
        await updateDeadlineColumns(admin, deadline, statusColumn, { [notificationIdColumn]: notificationId });
      }

      const result = await sendClientPush(
        admin,
        deadline.client_id,
        copy.title,
        copy.body,
        notificationId,
        undefined,
        { type: copy.type, deadlineAt: deadline.deadline_at },
      );

      if (result.acceptedCount > 0) {
        await updateDeadlineColumns(admin, deadline, statusColumn, {
          [statusColumn]: "sent",
          [sentAtColumn]: now.toISOString(),
          [claimedColumn]: null,
          [lastErrorColumn]: result.failures.length
            ? result.failures.join("; ").slice(0, 1000)
            : null,
        });
        sentCount += 1;
        continue;
      }

      const retryable = result.retryable && deadline.attempt_count < 3;
      const delayMinutes = deadline.attempt_count === 1 ? 2 : 10;
      await updateDeadlineColumns(admin, deadline, statusColumn, {
        [statusColumn]: retryable ? "pending" : "failed",
        [claimedColumn]: null,
        [nextAttemptColumn]: retryable
          ? new Date(now.getTime() + delayMinutes * 60_000).toISOString()
          : null,
        [lastErrorColumn]: result.failures.join("; ").slice(0, 1000)
          || "No client phone is registered for push notifications.",
      });
      failedCount += 1;
    } catch (error) {
      failedCount += 1;
      const retryable = deadline.attempt_count < 3;
      try {
        await updateDeadlineColumns(admin, deadline, statusColumn, {
          [statusColumn]: retryable ? "pending" : "failed",
          [claimedColumn]: null,
          [nextAttemptColumn]: retryable
            ? new Date(now.getTime() + 2 * 60_000).toISOString()
            : null,
          [lastErrorColumn]: errorText(error),
        });
      } catch (updateError) {
        console.error(`Could not record ${kind} delivery failure for ${deadline.client_id}:`, updateError);
      }
      console.error(`Could not process ${kind} deadline ${deadline.client_id}:`, error);
    }
  }

  return { claimed: deadlines.length, sent: sentCount, skipped: skippedCount, failed: failedCount };
}

async function processDueDeadlines(admin: ReturnType<typeof createClient>, now: Date) {
  const { data: dueData, error: dueError } = await admin.rpc("claim_due_client_deadlines", {
    p_now: now.toISOString(),
    p_limit: 50,
  });
  if (dueError) throw new Error(`Could not claim due client deadlines: ${dueError.message}`);
  const dueSummary = await deliverDeadlineBatch(admin, now, (dueData ?? []) as DeadlineRow[], "due");

  let reminderSummary = { claimed: 0, sent: 0, skipped: 0, failed: 0 };
  const { data: reminderData, error: reminderError } = await admin.rpc("claim_due_client_deadline_reminders", {
    p_now: now.toISOString(),
    p_limit: 50,
  });
  if (reminderError) {
    // Allow existing deployments without 20261209000000 migration to still deliver due-time notifications.
    if (reminderError.code !== "PGRST202" && reminderError.code !== "42883") {
      throw new Error(`Could not claim 24h client deadline reminders: ${reminderError.message}`);
    }
  } else {
    reminderSummary = await deliverDeadlineBatch(
      admin,
      now,
      (reminderData ?? []) as DeadlineRow[],
      "reminder_24h",
    );
  }

  return {
    claimed: dueSummary.claimed + reminderSummary.claimed,
    sent: dueSummary.sent + reminderSummary.sent,
    skipped: dueSummary.skipped + reminderSummary.skipped,
    failed: dueSummary.failed + reminderSummary.failed,
    due: dueSummary,
    reminder24h: reminderSummary,
  };
}

async function processOverdueAccountantRequestNotifications(
  admin: ReturnType<typeof createClient>,
  now: Date,
) {
  const { data, error } = await admin.rpc("create_overdue_accountant_request_notifications", {
    p_now: now.toISOString(),
    p_limit: 50,
  });
  if (error) {
    throw new Error(`Could not create overdue Accountant request notifications: ${error.message}`);
  }
  if (typeof data !== "number" || !Number.isInteger(data) || data < 0) {
    throw new Error("The overdue Accountant request notification dispatcher returned an invalid count.");
  }
  return data;
}

async function deliverOverdueAccountantWorkspacePush(serviceRoleKey: string) {
  const appUrl = Deno.env.get("COUNTADOCS_APP_URL")?.trim();
  if (!appUrl) {
    console.error("COUNTADOCS_APP_URL is not configured; overdue workspace push notifications remain queued.");
    return { status: "not_configured" };
  }

  let endpoint: URL;
  try {
    endpoint = new URL("/api/internal/accountant-overdue-push", appUrl);
  } catch {
    throw new Error("COUNTADOCS_APP_URL is not a valid application URL.");
  }
  if (endpoint.protocol !== "https:" && !["localhost", "127.0.0.1", "host.docker.internal"].includes(endpoint.hostname)) {
    throw new Error("COUNTADOCS_APP_URL must use HTTPS outside local development.");
  }

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${serviceRoleKey}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`The overdue workspace push dispatcher returned HTTP ${response.status}.`);
  }

  const result: unknown = await response.json();
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("The overdue workspace push dispatcher returned invalid data.");
  }
  console.info("Overdue Accountant workspace push dispatch result:", result);
  return result as Record<string, unknown>;
}

Deno.serve(async (request) => {
  if (request.method !== "POST") return jsonResponse(405, { error: "Use POST to run the deadline dispatcher." });

  const cronSecret = Deno.env.get("CLIENT_DEADLINE_CRON_SECRET");
  if (!secretMatches(request.headers.get("x-client-deadline-cron-secret"), cronSecret)) {
    return jsonResponse(401, { error: "Unauthorized." });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    console.error("Supabase function secrets are not configured.");
    return jsonResponse(500, { error: "Deadline delivery is not configured." });
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  try {
    const now = new Date();
    const result = await processDueDeadlines(admin, now);
    const overdueAccountantNotifications = await processOverdueAccountantRequestNotifications(admin, now);
    const overdueAccountantPush = await deliverOverdueAccountantWorkspacePush(serviceRoleKey);
    return jsonResponse(200, { ...result, overdueAccountantNotifications, overdueAccountantPush });
  } catch (error) {
    console.error("Could not process scheduled deadlines:", error);
    return jsonResponse(500, { error: "Could not process scheduled deadlines." });
  }
});
