import { getRequestAuthContext } from "@/lib/manager-auth-server";
import { syncClientDeadlineToExistingRequests } from "@/lib/client-accountant-sync";
import {
  formatDeadlineDateAndTime24,
  normalizeDeadlineTimeZone,
  sendClientPushNotification,
} from "@/lib/client-push-server";

const clientIdPattern = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+)$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function databaseErrorResponse(error: { code?: string; message: string }) {
  console.error("Could not save the client submission deadline:", error);
  if (error.code === "42P01" || error.code === "PGRST205" || error.code === "42703" || error.code === "PGRST204") {
    return Response.json(
      { error: "The client deadline database migration is missing. Apply supabase/migrations/20261208000000_client_submission_deadlines.sql in Supabase after the client documents migration, then try again." },
      { status: 503 },
    );
  }
  const code = error.code ? ` (${error.code})` : "";
  const details = process.env.NODE_ENV === "development"
    ? `: ${error.message.replace(/\s+/g, " ").slice(0, 240)}`
    : "";
  return Response.json(
    { error: `Could not save the client submission deadline${code}${details}. Check the server logs and try again.` },
    { status: 500 },
  );
}

export async function PATCH(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const { role } = authResult.context;
  if (role !== "manager" && role !== "platform_admin") {
    return Response.json({ error: "An authorized workspace account is required." }, { status: 403 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  if (!isRecord(payload)) {
    return Response.json({ error: "Invalid client deadline details." }, { status: 400 });
  }

  const clientId = typeof payload.clientId === "string" ? payload.clientId.trim() : "";
  const deadlineAt = payload.deadlineAt;
  const timeZone = normalizeDeadlineTimeZone(payload.timeZone);
  if (!clientIdPattern.test(clientId) || (deadlineAt !== null && typeof deadlineAt !== "string")) {
    return Response.json({ error: "Choose a valid client and submission deadline." }, { status: 400 });
  }

  let normalizedDeadline: string | null = null;
  let has24hReminderWindow = false;
  if (typeof deadlineAt === "string") {
    const date = new Date(deadlineAt);
    if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now()) {
      return Response.json({ error: "Choose a future date and time for the deadline." }, { status: 400 });
    }
    normalizedDeadline = date.toISOString();
    has24hReminderWindow = date.getTime() - Date.now() > 24 * 60 * 60 * 1000;
  }

  const { adminClient, user } = authResult.context;
  const { data: current, error: currentError } = await adminClient
    .from("clients")
    .select("id, email, document_set, deadline_at, deadline_notification_status, deadline_notification_last_error")
    .eq("id", clientId)
    .eq("manager_id", user.id)
    .maybeSingle();
  if (currentError) return databaseErrorResponse(currentError);
  if (!current) return Response.json({ error: "That client record was not found in your workspace." }, { status: 404 });
  if (current.deadline_notification_status === "processing") {
    return Response.json(
      { error: "The deadline notification is being sent now. Try changing the deadline again in a moment." },
      { status: 409 },
    );
  }

  const currentDeadline = typeof current.deadline_at === "string" ? new Date(current.deadline_at).toISOString() : null;
  if (currentDeadline === normalizedDeadline) {
    return Response.json({
      data: {
        id: String(current.id),
        deadline_at: currentDeadline,
        deadline_notification_status: current.deadline_notification_status,
        deadline_notification_last_error: current.deadline_notification_last_error,
      },
      error: null,
    });
  }

  const baseValues = {
    deadline_at: normalizedDeadline,
    deadline_notification_status: normalizedDeadline ? "pending" : null,
    deadline_notification_attempt_count: 0,
    deadline_notification_next_attempt_at: null,
    deadline_notification_claimed_at: null,
    deadline_notification_sent_at: null,
    deadline_notification_last_error: null,
    deadline_notification_id: null,
  };

  const extendedValues = {
    ...baseValues,
    deadline_timezone: normalizedDeadline ? timeZone : null,
    deadline_24h_reminder_status: normalizedDeadline
      ? (has24hReminderWindow ? "pending" : "skipped")
      : null,
    deadline_24h_reminder_attempt_count: 0,
    deadline_24h_reminder_next_attempt_at: null,
    deadline_24h_reminder_claimed_at: null,
    deadline_24h_reminder_sent_at: null,
    deadline_24h_reminder_last_error: null,
    deadline_24h_reminder_notification_id: null,
  };

  const runDeadlineUpdate = async (values: Record<string, unknown>) => {
    let update = adminClient
      .from("clients")
      .update(values)
      .eq("id", clientId)
      .eq("manager_id", user.id);
    update = current.deadline_at === null
      ? update.is("deadline_at", null)
      : update.eq("deadline_at", current.deadline_at);
    update = current.deadline_notification_status === null
      ? update.is("deadline_notification_status", null)
      : update.eq("deadline_notification_status", current.deadline_notification_status);
    return update
      .select("id, deadline_at, deadline_notification_status, deadline_notification_last_error")
      .maybeSingle();
  };

  let { data, error } = await runDeadlineUpdate(extendedValues);
  if (
    error
    && (error.code === "42703" || error.code === "PGRST204")
    && /(deadline_timezone|deadline_24h_reminder)/i.test(error.message)
  ) {
    ({ data, error } = await runDeadlineUpdate(baseValues));
  }

  if (error) return databaseErrorResponse(error);
  if (!data) {
    return Response.json(
      { error: "The deadline changed while you were editing it. Refresh the client record and try again." },
      { status: 409 },
    );
  }

  const requestSyncResult = await syncClientDeadlineToExistingRequests(adminClient, {
    managerId: user.id,
    clientId: Number(data.id),
    deadlineAt: data.deadline_at as string | null,
  });
  if (requestSyncResult.error) {
    console.error("Could not synchronize the updated deadline to assigned Accountant requests:", requestSyncResult.error);
    return Response.json(
      { error: "The client deadline was saved, but assigned Accountant requests could not be updated. Refresh and try again." },
      { status: 500 },
    );
  }

  let notificationResult: {
    status: "sent" | "skipped" | "failed";
    notificationId: string | null;
    acceptedCount: number;
    targetCount: number;
    error: string | null;
  } | null = null;

  if (normalizedDeadline) {
    const { dateLabel, timeLabel } = formatDeadlineDateAndTime24(normalizedDeadline, timeZone);
    const pushResult = await sendClientPushNotification(adminClient, {
      clientId: String(data.id),
      createdBy: user.id,
      title: "New Submission Deadline",
      body: `You have a new document submission deadline. Please submit your required documents before ${dateLabel} at ${timeLabel}.`,
      data: {
        type: "submission_deadline",
        deadlineAt: normalizedDeadline,
      },
    });
    notificationResult = {
      status: pushResult.status,
      notificationId: pushResult.notificationId,
      acceptedCount: pushResult.acceptedCount,
      targetCount: pushResult.targetCount,
      error: pushResult.failures.length ? pushResult.failures.join("; ") : null,
    };
  }

  return Response.json({
    data: {
      id: String(data.id),
      deadline_at: data.deadline_at as string | null,
      deadline_notification_status: data.deadline_notification_status as string | null,
      deadline_notification_last_error: data.deadline_notification_last_error as string | null,
    },
    notification: notificationResult,
    error: null,
  });
}
