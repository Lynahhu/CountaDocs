import { getWorkspaceTeamContext } from "@/lib/workspace-team-server";
import { isMissingWorkspaceNotificationTargetUrl } from "@/lib/workspace-notification-schema";

const managerOnlyDocumentNotificationTitles = [
  "Document submitted",
  "Document uploaded",
  "Request complete",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function databaseErrorResponse(operation: string, error: { code?: string; message: string }) {
  console.error(`Could not ${operation} workspace notifications:`, error);
  return Response.json(
    {
      error: `Could not ${operation} workspace notifications: ${error.message}`,
      ...(error.code ? { errorCode: error.code } : {}),
    },
    { status: 500 },
  );
}

export async function GET(request: Request) {
  const authResult = await getWorkspaceTeamContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, managerId, user } = authResult.context;
  const accountantView = new URL(request.url).searchParams.get("view") === "accountant";
  let notificationsQuery = adminClient
    .from("workspace_notifications")
    .select("id, sender_id, type, title, message, related_message_id, related_file_id, target_url, is_read, created_at")
    .eq("manager_id", managerId)
    .eq("recipient_id", user.id)
    .neq("type", "message");
  if (accountantView) {
    for (const title of managerOnlyDocumentNotificationTitles) {
      notificationsQuery = notificationsQuery.neq("title", title);
    }
  }
  const { data, error } = await notificationsQuery
    .order("created_at", { ascending: false })
    .limit(100);
  if (error && isMissingWorkspaceNotificationTargetUrl(error)) {
    let fallbackQuery = adminClient
      .from("workspace_notifications")
      .select("id, sender_id, type, title, message, related_message_id, related_file_id, is_read, created_at")
      .eq("manager_id", managerId)
      .eq("recipient_id", user.id)
      .neq("type", "message");
    if (accountantView) {
      for (const title of managerOnlyDocumentNotificationTitles) {
        fallbackQuery = fallbackQuery.neq("title", title);
      }
    }
    const fallback = await fallbackQuery
      .order("created_at", { ascending: false })
      .limit(100);
    if (fallback.error) return databaseErrorResponse("load", fallback.error);
    const notifications = (fallback.data ?? []).filter((notification) =>
      notification.type !== "message"
      && (
        !accountantView
        || notification.type !== "file"
        || !managerOnlyDocumentNotificationTitles.includes(notification.title)
      )
    );
    return Response.json({
      data: notifications.map((notification) => ({ ...notification, target_url: null })),
    }, { headers: { "Cache-Control": "no-store" } });
  }
  if (error) return databaseErrorResponse("load", error);

  const notifications = (data ?? []).filter((notification) =>
    notification.type !== "message"
    && (
      !accountantView
      || notification.type !== "file"
      || !managerOnlyDocumentNotificationTitles.includes(notification.title)
    )
  );
  return Response.json({ data: notifications }, { headers: { "Cache-Control": "no-store" } });
}

export async function PATCH(request: Request) {
  const authResult = await getWorkspaceTeamContext(request);
  if ("response" in authResult) return authResult.response;

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  const notificationId = isRecord(payload) ? payload.id : undefined;
  const notificationType = isRecord(payload) ? payload.type : undefined;
  if (
    notificationId !== undefined
    && (typeof notificationId !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(notificationId))
  ) {
    return Response.json({ error: "A valid notification ID is required." }, { status: 400 });
  }
  if (
    notificationType !== undefined
    && notificationType !== "message"
    && notificationType !== "nudge"
    && notificationType !== "reminder"
    && notificationType !== "update"
    && notificationType !== "file"
  ) {
    return Response.json({ error: "A valid notification type is required." }, { status: 400 });
  }

  const { adminClient, managerId, user } = authResult.context;
  const accountantView = new URL(request.url).searchParams.get("view") === "accountant";
  let update = adminClient
    .from("workspace_notifications")
    .update({ is_read: true })
    .eq("manager_id", managerId)
    .eq("recipient_id", user.id)
    .eq("is_read", false);
  if (typeof notificationId === "string") update = update.eq("id", notificationId);
  if (typeof notificationType === "string") update = update.eq("type", notificationType);
  if (accountantView) {
    for (const title of managerOnlyDocumentNotificationTitles) {
      update = update.neq("title", title);
    }
  }

  const { data, error } = await update.select("id");
  if (error) return databaseErrorResponse("mark as read", error);
  return Response.json({ data: { readCount: data?.length ?? 0 } });
}
