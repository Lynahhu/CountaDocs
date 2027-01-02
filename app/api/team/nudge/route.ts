import { checkRateLimit } from "@/lib/rate-limit";
import {
  resolveConnectedAccountantForWorkspace,
  syncClientRequestToAccountant,
} from "@/lib/client-accountant-sync";
import { getWorkspaceTeamContext } from "@/lib/workspace-team-server";
import { getRequiredDocumentCount } from "@/lib/client-request-progress";
import {
  createAndSendWorkspaceNotifications,
  type WorkspaceNotificationInsert,
} from "@/lib/workspace-notification-delivery";
import type { WorkspaceNotification, WorkspacePushDeliverySummary } from "@/lib/workspace-push";

const notificationTypes = new Set(["nudge", "reminder", "update"]);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function databaseErrorResponse(
  operation: string,
  error: { code?: string; message: string; status?: number },
) {
  const statusCode = typeof error.status === "number" && error.status >= 400 && error.status <= 599
    ? error.status
    : 500;
  console.error(`Could not ${operation} for a workspace nudge:`, {
    statusCode,
    code: error.code ?? null,
    message: error.message,
  });
  return Response.json({
    error: `${operation}: ${error.message}`,
    ...(error.code ? { errorCode: error.code } : {}),
    statusCode,
  }, { status: statusCode });
}

function failureResponse(operation: string, error: unknown) {
  const record = isRecord(error) ? error : null;
  const message = error instanceof Error
    ? error.message
    : typeof record?.message === "string" ? record.message : String(error);
  const statusValue = typeof record?.statusCode === "number"
    ? record.statusCode
    : typeof record?.status === "number" ? record.status : null;
  const statusCode = statusValue !== null && statusValue >= 400 && statusValue <= 599
    ? statusValue
    : 500;
  const code = typeof record?.code === "string" ? record.code : null;
  console.error(`Could not ${operation} for a workspace nudge:`, {
    statusCode,
    code,
    message,
  });
  return Response.json({
    error: `${operation}: ${message}`,
    ...(code ? { errorCode: code } : {}),
    statusCode,
  }, { status: statusCode });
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
  const clientIdValue = isRecord(payload) ? payload.clientId : undefined;
  const targetViewValue = isRecord(payload) ? payload.targetView : undefined;
  const type = typeValue === undefined ? "nudge" : typeValue;
  const targetView = targetViewValue === undefined ? null : targetViewValue;
  const recipientId = recipientValue === undefined || recipientValue === ""
    ? null
    : recipientValue;
  const requestId = requestIdValue === undefined || requestIdValue === ""
    ? null
    : requestIdValue;
  const hasClientId = clientIdValue !== undefined && clientIdValue !== null && clientIdValue !== "";
  const clientId = hasClientId && typeof clientIdValue === "string" && uuidPattern.test(clientIdValue.trim())
    ? clientIdValue.trim()
    : null;
  const requestSpecificNudge = (type === "nudge" || type === "reminder")
    && (typeof requestId === "string" || clientId !== null);
  if ((!message && !requestSpecificNudge) || message.length > 500) {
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
  if (hasClientId && !clientId) {
    return Response.json({ error: "Choose a valid client." }, { status: 400 });
  }
  if (clientId !== null && (recipientId !== null || requestId !== null)) {
    return Response.json({ error: "Choose either a client or an Accountant request recipient." }, { status: 400 });
  }

  let linkedRequest: {
    id: string;
    accountant_id: string;
    label: string;
    required_document_count: number;
    deadline_at: string | null;
    status: string;
  } | null = null;
  let linkedClient: {
    label: string;
    deadline_at: string | null;
    required_document_count: number;
    uploaded_count: number;
  } | null = null;
  let uploadedCount = 0;
  let clientRecipientIds: string[] | null = null;
  if (clientId !== null) {
    const { data: client, error: clientError } = await adminClient
      .from("clients")
      .select("document_set, deadline_at")
      .eq("id", clientId)
      .eq("manager_id", managerId)
      .maybeSingle();
    if (clientError) {
      return databaseErrorResponse("Could not load the selected client", clientError);
    }
    if (!client) {
      return Response.json({ error: "That client was not found in this workspace." }, { status: 404 });
    }
    const requestLabel = typeof client.document_set === "string" ? client.document_set.trim() : "";
    if (requestLabel) {
      linkedClient = {
        label: requestLabel,
        deadline_at: typeof client.deadline_at === "string" ? client.deadline_at : null,
        required_document_count: getRequiredDocumentCount(requestLabel),
        uploaded_count: 0,
      };
    }

    const { data: requests, error: requestsError } = await adminClient
      .from("accountant_document_requests")
      .select("id, accountant_id, required_document_count, status")
      .eq("manager_id", managerId)
      .eq("client_id", clientId)
      .limit(100);
    if (requestsError) {
      return databaseErrorResponse("Could not load the client's Accountant requests", requestsError);
    }
    const requestIds = (requests ?? []).map((item) => item.id);
    const { data: documents, error: documentsError } = requestIds.length
      ? await adminClient
        .from("accountant_private_documents")
        .select("accountant_request_id")
        .eq("manager_id", managerId)
        .in("accountant_request_id", requestIds)
        .limit(10_000)
      : { data: [], error: null };
    if (documentsError) {
      return databaseErrorResponse("Could not check the client's Accountant request progress", documentsError);
    }
    const uploadedCounts = new Map<string, number>();
    for (const document of documents ?? []) {
      uploadedCounts.set(
        document.accountant_request_id,
        (uploadedCounts.get(document.accountant_request_id) ?? 0) + 1,
      );
    }
    const activeRequests = (requests ?? []).filter((item) => item.status !== "cancelled");
    clientRecipientIds = Array.from(new Set(
      activeRequests
        .filter((item) => (uploadedCounts.get(item.id) ?? 0) < item.required_document_count)
        .map((item) => item.accountant_id),
    ));

    if (!clientRecipientIds.length && activeRequests.length > 0) {
      return Response.json(
        { error: "All Accountant requests for this client are complete; no reminder was sent." },
        { status: 409 },
      );
    }
    if (!clientRecipientIds.length && (requests ?? []).length > 0) {
      return Response.json(
        { error: "This client's Accountant requests have been cancelled; create a new request before sending a reminder." },
        { status: 409 },
      );
    }

    if (!clientRecipientIds.length) {
      const connectedAccountant = await resolveConnectedAccountantForWorkspace(adminClient, managerId, {
        fallbackToSingleConnectedAccountant: true,
      });
      if (connectedAccountant.error) {
        return databaseErrorResponse("Could not resolve the Accountant for this client", connectedAccountant.error);
      }
      if (!connectedAccountant.accountantId) {
        return Response.json(
          { error: "This client has no uniquely assigned Accountant. Connect one Accountant or create an Accountant request for this client first." },
          { status: 409 },
        );
      }
      const requestLabel = typeof client.document_set === "string" ? client.document_set.trim() : "";
      if (requestLabel) {
        const requestSynced = await syncClientRequestToAccountant(adminClient, {
          managerId,
          clientId,
          documentSet: requestLabel,
          deadlineAt: typeof client.deadline_at === "string" ? client.deadline_at : null,
          accountantId: connectedAccountant.accountantId,
        });
        if (!requestSynced) {
          return Response.json(
            { error: "Could not synchronize this client request to the Accountant workspace." },
            { status: 500 },
          );
        }
      }
      if (requestLabel) {
        const { data: syncedRequest, error: syncedRequestError } = await adminClient
          .from("accountant_document_requests")
          .select("id, accountant_id, label, required_document_count, deadline_at, status")
          .eq("manager_id", managerId)
          .eq("client_id", clientId)
          .eq("accountant_id", connectedAccountant.accountantId)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (syncedRequestError) {
          return databaseErrorResponse("Could not load the synchronized Accountant request", syncedRequestError);
        }
        if (syncedRequest?.status === "cancelled") {
          return Response.json(
            { error: "This client's Accountant request was cancelled; create a new request before sending a reminder." },
            { status: 409 },
          );
        }
        if (syncedRequest) {
          const { count, error: syncedDocumentsError } = await adminClient
            .from("accountant_private_documents")
            .select("id", { count: "exact", head: true })
            .eq("accountant_request_id", syncedRequest.id)
            .eq("manager_id", managerId)
            .eq("accountant_id", connectedAccountant.accountantId);
          if (syncedDocumentsError) {
            return databaseErrorResponse("Could not check the synchronized Accountant request's uploads", syncedDocumentsError);
          }
          linkedRequest = syncedRequest;
          uploadedCount = count ?? 0;
          if (linkedClient) linkedClient.uploaded_count = uploadedCount;
          if (uploadedCount >= syncedRequest.required_document_count) {
            return Response.json({ error: "That document request is already complete." }, { status: 409 });
          }
        }
      }
      clientRecipientIds = [connectedAccountant.accountantId];
    }
  }

  if (typeof requestId === "string") {
    const requestResult = await adminClient
      .from("accountant_document_requests")
      .select("id, accountant_id, label, required_document_count, deadline_at, status")
      .eq("id", requestId)
      .eq("manager_id", managerId)
      .maybeSingle();
    if (requestResult.error) {
      return databaseErrorResponse("Could not load the selected Accountant request", requestResult.error);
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
      return databaseErrorResponse("Could not check the selected Accountant request's uploads", documentsResult.error);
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
    return databaseErrorResponse("Could not load workspace accountants", membersError);
  }
  const effectiveRecipientId = linkedRequest?.accountant_id ?? recipientId;
  const recipients = clientRecipientIds
    ? (members ?? []).filter((member) => clientRecipientIds.includes(member.user_id))
    : effectiveRecipientId
    ? (members ?? []).filter((member) => member.user_id === effectiveRecipientId)
    : members ?? [];
  if (clientRecipientIds && recipients.length !== clientRecipientIds.length) {
    return Response.json({ error: "The Accountant assigned to this client is no longer connected to the workspace." }, { status: 409 });
  }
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
    return databaseErrorResponse("Could not load the Manager name", profileError);
  }

  const managerName = managerProfile?.full_name || user.email?.split("@")[0] || "Your manager";
  const now = Date.now();
  const linkedRequestIsOverdue = linkedRequest
    && (type === "nudge" || type === "reminder")
    && linkedRequest.deadline_at !== null
    && Date.parse(linkedRequest.deadline_at) < now
    && uploadedCount < linkedRequest.required_document_count;
  const linkedClientIsOverdue = linkedClient
    && (type === "nudge" || type === "reminder")
    && linkedClient.deadline_at !== null
    && Date.parse(linkedClient.deadline_at) < now
    && linkedClient.uploaded_count < linkedClient.required_document_count;
  const requestIsOverdue = Boolean(linkedRequestIsOverdue || linkedClientIsOverdue);
  const titlePrefix = requestIsOverdue
    ? `Overdue ${type === "reminder" ? "reminder" : "nudge"}`
    : type === "update" ? "Important update" : type === "reminder" ? "Reminder" : "Nudge";
  const nudgeRequestLabel = linkedRequest?.label ?? linkedClient?.label;
  const nudgeDeadline = linkedRequest?.deadline_at ?? linkedClient?.deadline_at;
  const requestDueDate = nudgeDeadline
    ? new Intl.DateTimeFormat("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    }).format(new Date(nudgeDeadline))
    : "date not set";
  const notificationTitle = requestSpecificNudge && nudgeRequestLabel
    ? `Reminder: ${nudgeRequestLabel}`
    : `${titlePrefix} from ${managerName}`;
  const notificationMessage = requestSpecificNudge && nudgeRequestLabel
    ? `${managerName} sent a nudge to upload documents for ${nudgeRequestLabel} (due ${requestDueDate}).`
    : message;
  const targetUrl = targetView === "documents" || linkedRequest
    ? `/accountant?workspaceId=${encodeURIComponent(managerId)}&view=documents`
    : null;
  const notificationRows: WorkspaceNotificationInsert[] = recipients.map((member) => ({
    manager_id: managerId,
    recipient_id: member.user_id,
    sender_id: user.id,
    ...(linkedRequest ? { accountant_request_id: linkedRequest.id } : {}),
    type,
    title: notificationTitle,
    message: notificationMessage,
    is_read: false,
    target_url: targetUrl,
  }));
  const preparePushNotifications = (notifications: WorkspaceNotification[]) => notifications.map((notification) => {
    if (!requestSpecificNudge && requestIsOverdue && linkedRequest?.deadline_at) {
      const deadlineDate = new Intl.DateTimeFormat("en-GB", {
        day: "numeric",
        month: "short",
        year: "numeric",
        timeZone: "UTC",
      }).format(new Date(linkedRequest.deadline_at));
      return {
        ...notification,
        pushTitle: `Overdue: ${linkedRequest.label}`,
        pushBody: `Documents are past due (${deadlineDate}). Please upload them as soon as possible.`,
      };
    }

    if (!requestSpecificNudge && linkedClientIsOverdue && linkedClient?.deadline_at) {
      const deadlineDate = new Intl.DateTimeFormat("en-GB", {
        day: "numeric",
        month: "short",
        year: "numeric",
        timeZone: "UTC",
      }).format(new Date(linkedClient.deadline_at));
      return {
        ...notification,
        pushTitle: `Overdue: ${linkedClient.label}`,
        pushBody: `Documents are past due (${deadlineDate}). Please upload them as soon as possible.`,
      };
    }

    return type === "reminder" && !requestSpecificNudge
      ? { ...notification, pushTitle: "Document reminder" }
      : notification;
  });
  let notifications: WorkspaceNotification[] = [];
  let pushDelivery: WorkspacePushDeliverySummary = {
    status: "no_subscriptions",
    attempted: 0,
    sent: 0,
    failed: 0,
    recipientsWithoutSubscription: 0,
    recipientsPushDisabled: 0,
    recipientsWithoutWorkspaceMembership: 0,
  };
  try {
    ({ notifications, pushDelivery } = await createAndSendWorkspaceNotifications(
      adminClient,
      managerId,
      notificationRows,
      preparePushNotifications,
    ));
  } catch (deliveryError: unknown) {
    return failureResponse("Could not create and deliver the workspace notification", deliveryError);
  }
  console.info("[Workspace Nudge] delivery summary:", {
    managerId,
    recipientIds: recipients.map((recipient) => recipient.user_id),
    insertedNotificationCount: notifications.length,
    pushDelivery,
  });
  return Response.json({ data: { sentCount: notifications.length, pushDelivery } }, { status: 201 });
}
