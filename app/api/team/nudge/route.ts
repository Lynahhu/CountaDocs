import { checkRateLimit } from "@/lib/rate-limit";
import { getWorkspaceTeamContext } from "@/lib/workspace-team-server";
import { isMissingWorkspaceNotificationTargetUrl } from "@/lib/workspace-notification-schema";
import { sendWorkspacePushNotifications, type WorkspaceNotification } from "@/lib/workspace-push";

const notificationTypes = new Set(["nudge", "reminder", "update"]);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function POST(request: Request) {
  const authResult = await getWorkspaceTeamContext(request, true);
  if ("response" in authResult) return authResult.response;

  const { adminClient, managerId, user } = authResult.context;
  const rate = checkRateLimit("workspace-accountant-nudge", managerId, 20, 60 * 60 * 1000);
  if (!rate.allowed) {
    return Response.json(
      { error: "Too many nudges sent. Please try again later." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  const message = isRecord(payload) && typeof payload.message === "string" ? payload.message.trim() : "";
  const typeValue = isRecord(payload) ? payload.type : undefined;
  const recipientValue = isRecord(payload) ? payload.recipientId : undefined;
  const requestIdValue = isRecord(payload) ? payload.requestId : undefined;
  const targetViewValue = isRecord(payload) ? payload.targetView : undefined;
  const type = typeValue === undefined ? "nudge" : typeValue;
  const targetView = targetViewValue === undefined ? null : targetViewValue;
  const recipientId = recipientValue === undefined || recipientValue === ""
    ? null
    : recipientValue;
  const requestId = requestIdValue === undefined || requestIdValue === ""
    ? null
    : requestIdValue;
  if (!message || message.length > 500) {
    return Response.json({ error: "Enter a notification message of 1 to 500 characters." }, { status: 400 });
  }
  if (typeof type !== "string" || !notificationTypes.has(type)) {
    return Response.json({ error: "Choose a valid notification type." }, { status: 400 });
  }
  if (targetView !== null && targetView !== "documents") {
    return Response.json({ error: "Choose a valid workspace notification destination." }, { status: 400 });
  }
  if (recipientId !== null && (typeof recipientId !== "string" || !uuidPattern.test(recipientId))) {
    return Response.json({ error: "Choose a valid accountant recipient." }, { status: 400 });
  }
  if (requestId !== null && (typeof requestId !== "string" || !uuidPattern.test(requestId))) {
    return Response.json({ error: "Choose a valid document request." }, { status: 400 });
  }

  let linkedRequest: {
    id: string;
    accountant_id: string;
    label: string;
    required_document_count: number;
    deadline_at: string | null;
    status: string;
  } | null = null;
  let uploadedCount = 0;
  if (typeof requestId === "string") {
    const requestResult = await adminClient
      .from("accountant_document_requests")
      .select("id, accountant_id, label, required_document_count, deadline_at, status")
      .eq("id", requestId)
      .eq("manager_id", managerId)
      .maybeSingle();
    if (requestResult.error) {
      console.error("Could not load the Accountant request for a nudge:", requestResult.error);
      return Response.json({ error: "Could not verify the selected document request." }, { status: 500 });
    }
    if (!requestResult.data) {
      return Response.json({ error: "That document request was not found in this workspace." }, { status: 404 });
    }
    linkedRequest = requestResult.data;
    if (linkedRequest.status === "cancelled") {
      return Response.json({ error: "A cancelled document request cannot receive a nudge." }, { status: 409 });
    }

    const documentsResult = await adminClient
      .from("accountant_private_documents")
      .select("id", { count: "exact", head: true })
      .eq("accountant_request_id", linkedRequest.id)
      .eq("manager_id", managerId)
      .eq("accountant_id", linkedRequest.accountant_id);
    if (documentsResult.error) {
      console.error("Could not check the selected Accountant request's uploads:", documentsResult.error);
      return Response.json({ error: "Could not verify the selected request's upload status." }, { status: 500 });
    }
    uploadedCount = documentsResult.count ?? 0;
    if (uploadedCount >= linkedRequest.required_document_count) {
      return Response.json({ error: "That document request is already complete." }, { status: 409 });
    }
    if (recipientId && recipientId !== linkedRequest.accountant_id) {
      return Response.json({ error: "A request-specific nudge must go to its assigned Accountant." }, { status: 400 });
    }
  }

  const { data: members, error: membersError } = await adminClient
    .from("workspace_members")
    .select("user_id")
    .eq("manager_id", managerId)
    .eq("role", "accountant")
    .limit(100);
  if (membersError) {
    console.error("Could not load accountants for a workspace nudge:", membersError);
    return Response.json({ error: "Could not load workspace accountants." }, { status: 500 });
  }
  const effectiveRecipientId = linkedRequest?.accountant_id ?? recipientId;
  const recipients = effectiveRecipientId
    ? (members ?? []).filter((member) => member.user_id === effectiveRecipientId)
    : members ?? [];
  if (effectiveRecipientId && !recipients.length) {
    return Response.json({ error: "That accountant is not a member of this workspace." }, { status: 404 });
  }
  if (!recipients.length) {
    return Response.json({ error: "Invite an accountant before sending a nudge." }, { status: 409 });
  }

  const { data: managerProfile, error: profileError } = await adminClient
    .from("profiles")
    .select("full_name")
    .eq("id", user.id)
    .maybeSingle();
  if (profileError) {
    console.error("Could not load the manager name for a workspace nudge:", profileError);
    return Response.json({ error: "Could not prepare the workspace nudge." }, { status: 500 });
  }

  const managerName = managerProfile?.full_name || user.email?.split("@")[0] || "Your manager";
  const requestIsOverdue = linkedRequest
    && (type === "nudge" || type === "reminder")
    && linkedRequest.deadline_at !== null
    && Date.parse(linkedRequest.deadline_at) < Date.now()
    && uploadedCount < linkedRequest.required_document_count;
  const titlePrefix = requestIsOverdue
    ? `Overdue ${type === "reminder" ? "reminder" : "nudge"}`
    : type === "update" ? "Important update" : type === "reminder" ? "Reminder" : "Nudge";
  const targetUrl = targetView === "documents" || linkedRequest
    ? `/accountant?workspaceId=${encodeURIComponent(managerId)}&view=documents`
    : null;
  const notificationRows = (includeTargetUrl: boolean) => recipients.map((member) => ({
    manager_id: managerId,
    recipient_id: member.user_id,
    sender_id: user.id,
    type,
    title: `${titlePrefix} from ${managerName}`,
    message,
    ...(includeTargetUrl ? { target_url: targetUrl } : {}),
  }));
  const notificationFields = "id, recipient_id, title, message, type";
  const { data, error } = await adminClient
    .from("workspace_notifications")
    .insert(notificationRows(true))
    .select(`${notificationFields}, target_url`);
  let notifications: WorkspaceNotification[];
  if (error) {
    if (!isMissingWorkspaceNotificationTargetUrl(error)) {
      console.error("Could not send workspace accountant nudges:", error);
      return Response.json({ error: "Could not send the nudge to workspace accountants." }, { status: 500 });
    }

    const fallback = await adminClient
      .from("workspace_notifications")
      .insert(notificationRows(false))
      .select(notificationFields);
    if (fallback.error) {
      console.error("Could not send workspace accountant nudges:", fallback.error);
      return Response.json({ error: "Could not send the nudge to workspace accountants." }, { status: 500 });
    }
    notifications = (fallback.data ?? []).map((notification) => ({
      ...notification,
      target_url: null,
    }));
  } else {
    notifications = data ?? [];
  }

  await sendWorkspacePushNotifications(adminClient, managerId, notifications);
  return Response.json({ data: { sentCount: notifications.length } }, { status: 201 });
}
