import { getWorkspaceTeamContext } from "@/lib/workspace-team-server";
import { resolveConnectedAccountantForWorkspace } from "@/lib/client-accountant-sync";
import { createAndSendWorkspaceNotifications } from "@/lib/workspace-notification-delivery";
import type { WorkspacePushDeliverySummary } from "@/lib/workspace-push";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const documentTypePattern = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;
const maximumDeadline = 10 * 365 * 24 * 60 * 60 * 1000;

type DatabaseError = { code?: string; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function databaseErrorResponse(operation: string, error: DatabaseError) {
  console.error(`Could not ${operation} Accountant requests:`, error);
  return Response.json(
    { error: `Could not ${operation} Accountant requests${error.code ? ` (${error.code})` : ""}.` },
    { status: 500 },
  );
}

function parseDeadline(value: unknown): string | null | undefined {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") return undefined;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || timestamp > Date.now() + maximumDeadline) {
    return undefined;
  }
  return new Date(timestamp).toISOString();
}

function parseClientId(value: unknown): string | null | undefined {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !uuidPattern.test(value.trim())) return undefined;
  return value.trim();
}

export async function GET(request: Request) {
  const authResult = await getWorkspaceTeamContext(request, true);
  if ("response" in authResult) return authResult.response;
  const { adminClient, managerId, user } = authResult.context;
  if (managerId !== user.id) {
    return Response.json({ error: "Only the workspace manager can view Accountant requests." }, { status: 403 });
  }

  const [membersResult, typesResult, clientsResult, requestsResult] = await Promise.all([
    adminClient
      .from("workspace_members")
      .select("user_id")
      .eq("manager_id", managerId)
      .eq("role", "accountant")
      .order("joined_at", { ascending: true })
      .limit(500),
    adminClient
      .from("workspace_document_types")
      .select("value, label, description")
      .eq("manager_id", managerId)
      .eq("is_enabled", true)
      .neq("value", "other")
      .order("created_at", { ascending: true }),
    adminClient
      .from("clients")
      .select("id, name, company_name")
      .eq("manager_id", managerId)
      .order("created_at", { ascending: false })
      .limit(500),
    adminClient
      .from("accountant_document_requests")
      .select("id, manager_id, accountant_id, client_id, document_type, label, description, required_document_count, deadline_at, status, submitted_at, created_at, updated_at")
      .eq("manager_id", managerId)
      .order("created_at", { ascending: false })
      .limit(1000),
  ]);
  if (membersResult.error) return databaseErrorResponse("load Accountant members for", membersResult.error);
  if (typesResult.error) return databaseErrorResponse("load available document types for", typesResult.error);
  if (clientsResult.error) return databaseErrorResponse("load workspace clients for", clientsResult.error);
  if (requestsResult.error) return databaseErrorResponse("load", requestsResult.error);

  const accountantIds = (membersResult.data ?? []).map((member) => member.user_id);
  const actualProfilesResult = accountantIds.length > 0
    ? await adminClient
      .from("profiles")
      .select("id, full_name, email")
      .in("id", accountantIds)
    : { data: [], error: null };
  if (actualProfilesResult.error) {
    return databaseErrorResponse("load Accountant profiles for", actualProfilesResult.error);
  }
  const profilesById = new Map((actualProfilesResult.data ?? []).map((profile) => [profile.id, profile]));
  const clientsById = new Map((clientsResult.data ?? []).map((client) => [client.id, client]));
  const requestRows = requestsResult.data ?? [];
  const requestIds = requestRows.map((row) => row.id);
  const documentsResult = requestIds.length > 0
    ? await adminClient
      .from("accountant_private_documents")
      .select("id, accountant_request_id, accountant_id, document_type, file_name, mime_type, size_bytes, storage_path, created_at")
      .eq("manager_id", managerId)
      .in("accountant_request_id", requestIds)
      .order("created_at", { ascending: false })
      .limit(1000)
    : { data: [], error: null };
  if (documentsResult.error) {
    return databaseErrorResponse("load files for Accountant requests", documentsResult.error);
  }

  let documents: Array<{
    id: string;
    accountant_request_id: string;
    accountant_id: string;
    document_type: string;
    file_name: string;
    mime_type: string;
    size_bytes: number;
    created_at: string;
    signed_url: string;
  }>;
  try {
    documents = await Promise.all((documentsResult.data ?? []).map(async (document) => {
      const { data, error } = await adminClient.storage
        .from("accountant-private-documents")
        .createSignedUrl(document.storage_path, 60 * 60, { download: document.file_name });
      if (error) throw error;
      return {
        id: document.id,
        accountant_request_id: document.accountant_request_id,
        accountant_id: document.accountant_id,
        document_type: document.document_type,
        file_name: document.file_name,
        mime_type: document.mime_type,
        size_bytes: Number(document.size_bytes),
        created_at: document.created_at,
        signed_url: data.signedUrl,
      };
    }));
  } catch (error: unknown) {
    console.error("Could not create secure links for Accountant request files:", error);
    return Response.json({ error: "Could not create secure download links for Accountant request files." }, { status: 500 });
  }
  const documentsByRequest = new Map<string, typeof documents>();
  for (const document of documents) {
    const requestDocuments = documentsByRequest.get(document.accountant_request_id) ?? [];
    requestDocuments.push(document);
    documentsByRequest.set(document.accountant_request_id, requestDocuments);
  }

  return Response.json({
    data: {
      accountants: accountantIds.map((id) => {
        const profile = profilesById.get(id);
        return {
          id,
          name: profile?.full_name?.trim() || profile?.email?.split("@")[0] || "Accountant",
          email: profile?.email ?? "",
        };
      }),
      documentTypes: (typesResult.data ?? []).filter((type) =>
        type.value !== "other" && type.label.trim().toLocaleLowerCase() !== "other"
      ),
      clients: clientsResult.data ?? [],
      requests: requestRows.map((row) => ({
        ...row,
        uploaded_count: Math.min(
          (documentsByRequest.get(row.id) ?? []).length,
          row.required_document_count,
        ),
        client: row.client_id ? clientsById.get(row.client_id) ?? null : null,
        files: documentsByRequest.get(row.id) ?? [],
      })),
    },
  }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const authResult = await getWorkspaceTeamContext(request, true);
  if ("response" in authResult) return authResult.response;
  const { adminClient, managerId, user } = authResult.context;
  if (managerId !== user.id) {
    return Response.json({ error: "Only the workspace manager can create Accountant requests." }, { status: 403 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  if (!isRecord(payload)) {
    return Response.json({ error: "Choose an Accountant, document type, and deadline." }, { status: 400 });
  }

  const rawAccountantId = typeof payload.accountantId === "string" ? payload.accountantId.trim() : "";
  const rawAccountantEmail = typeof payload.accountantEmail === "string" ? payload.accountantEmail.trim() : "";
  const documentType = typeof payload.documentType === "string" ? payload.documentType : "";
  const clientId = parseClientId(payload.clientId);
  const deadlineAt = parseDeadline(payload.deadlineAt);
  if (
    (!uuidPattern.test(rawAccountantId) && !rawAccountantEmail)
    || !documentTypePattern.test(documentType)
    || documentType === "other"
    || documentType.length > 80
    || clientId === undefined
    || deadlineAt === undefined
  ) {
    return Response.json({ error: "Choose a valid Accountant, document type, client, and deadline." }, { status: 400 });
  }

  const resolvedAccountant = await resolveConnectedAccountantForWorkspace(adminClient, managerId, {
    accountantId: uuidPattern.test(rawAccountantId) ? rawAccountantId : null,
    accountantEmail: rawAccountantEmail || null,
  });
  if (resolvedAccountant.error) return databaseErrorResponse("verify the selected Accountant for", resolvedAccountant.error);
  const accountantId = resolvedAccountant.accountantId;
  if (!accountantId) {
    return Response.json(
      { error: "That Accountant is not connected to this workspace yet. Connect them via QR or access code first." },
      { status: 404 },
    );
  }

  const typeResult = await adminClient
    .from("workspace_document_types")
    .select("value, label, description")
    .eq("manager_id", managerId)
    .eq("value", documentType)
    .eq("is_enabled", true)
    .maybeSingle();
  if (typeResult.error) return databaseErrorResponse("verify the selected document type for", typeResult.error);
    if (
      !typeResult.data
      || typeResult.data.value === "other"
      || typeResult.data.label.trim().toLocaleLowerCase() === "other"
    ) {
      return Response.json({ error: "That document type is not enabled in this workspace." }, { status: 400 });
    }

  if (clientId) {
    const { data: client, error } = await adminClient
      .from("clients")
      .select("id")
      .eq("id", clientId)
      .eq("manager_id", managerId)
      .maybeSingle();
    if (error) return databaseErrorResponse("verify the selected client for", error);
    if (!client) return Response.json({ error: "That client is not in this workspace." }, { status: 400 });
  }

  const { data, error } = await adminClient
    .from("accountant_document_requests")
    .insert({
      manager_id: managerId,
      accountant_id: accountantId,
      client_id: clientId,
      document_type: typeResult.data.value,
      label: typeResult.data.label,
      required_document_count: 1,
      description: typeResult.data.description,
      deadline_at: deadlineAt,
      created_by: user.id,
    })
    .select("id, accountant_id, client_id, document_type, label, description, required_document_count, deadline_at, status, submitted_at, created_at, updated_at")
    .single();
  if (error) return databaseErrorResponse("create", error);

  const { data: managerProfile, error: managerProfileError } = await adminClient
    .from("profiles")
    .select("full_name")
    .eq("id", user.id)
    .maybeSingle();
  if (managerProfileError) {
    console.error("Could not load the Manager name for the new request notification:", managerProfileError);
  }
  const managerName = managerProfile?.full_name?.trim() || user.email?.split("@")[0] || "Your manager";
  const dueDate = data.deadline_at
    ? new Intl.DateTimeFormat("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    }).format(new Date(data.deadline_at))
    : "no due date set";
  let notificationDelivery:
    | { pushDelivery: WorkspacePushDeliverySummary }
    | { error: string; statusCode: number; errorCode?: string }
    | undefined;
  try {
    const { notifications, pushDelivery } = await createAndSendWorkspaceNotifications(
      adminClient,
      managerId,
      [{
        manager_id: managerId,
        recipient_id: accountantId,
        sender_id: user.id,
        accountant_request_id: data.id,
        type: "reminder",
        title: `New request: ${data.label}`,
        message: `${managerName} requested documents (due ${dueDate}).`,
      }],
    );
    if (notifications.length > 0) {
      console.info("Accountant new request Web Push delivery result:", {
        managerId,
        notificationIds: notifications.map((notification) => notification.id),
        recipientIds: notifications.map((notification) => notification.recipient_id),
        ...pushDelivery,
      });
    }
    notificationDelivery = { pushDelivery };
  } catch (notificationError: unknown) {
    const record = notificationError !== null && typeof notificationError === "object"
      ? notificationError as { code?: unknown; status?: unknown; message?: unknown }
      : null;
    const message = notificationError instanceof Error
      ? notificationError.message
      : typeof record?.message === "string" ? record.message : String(notificationError);
    const statusCode = typeof record?.status === "number" && record.status >= 400 && record.status <= 599
      ? record.status
      : 500;
    const errorCode = typeof record?.code === "string" ? record.code : undefined;
    console.error("Could not create and deliver the new Accountant request notification:", {
      statusCode,
      errorCode,
      message,
    });
    notificationDelivery = { error: message, statusCode, ...(errorCode ? { errorCode } : {}) };
  }

  return Response.json({ data, notificationDelivery }, { status: 201, headers: { "Cache-Control": "no-store" } });
}

export async function PATCH(request: Request) {
  const authResult = await getWorkspaceTeamContext(request, true);
  if ("response" in authResult) return authResult.response;
  const { adminClient, managerId, user } = authResult.context;
  if (managerId !== user.id) {
    return Response.json({ error: "Only the workspace manager can update Accountant requests." }, { status: 403 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  if (!isRecord(payload) || typeof payload.id !== "string" || !uuidPattern.test(payload.id)) {
    return Response.json({ error: "A valid request ID is required." }, { status: 400 });
  }
  const deadlineAt = parseDeadline(payload.deadlineAt);
  if (deadlineAt === undefined) {
    return Response.json({ error: "Choose a valid deadline or clear the deadline." }, { status: 400 });
  }

  const deadlineUpdate: {
    deadline_at: string | null;
    updated_at: string;
    overdue_notified_at?: null;
  } = {
    deadline_at: deadlineAt,
    updated_at: new Date().toISOString(),
  };
  if (deadlineAt && Date.parse(deadlineAt) > Date.now()) {
    deadlineUpdate.overdue_notified_at = null;
  }

  const { data, error } = await adminClient
    .from("accountant_document_requests")
    .update(deadlineUpdate)
    .eq("id", payload.id)
    .eq("manager_id", managerId)
    .eq("status", "pending")
    .select("id, accountant_id, label, deadline_at, status, updated_at")
    .maybeSingle();
  if (error) return databaseErrorResponse("update the deadline for", error);
  if (!data) return Response.json({ error: "Only a pending request in this workspace can be updated." }, { status: 409 });

  const dueText = deadlineAt
    ? new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", hourCycle: "h23" }).format(new Date(deadlineAt))
    : "cleared";
  try {
    await createAndSendWorkspaceNotifications(adminClient, managerId, [{
      manager_id: managerId,
      recipient_id: data.accountant_id,
      sender_id: user.id,
      type: "update",
      title: "Request deadline updated",
      message: `${data.label} deadline: ${dueText}.`,
    }]);
  } catch (notificationError: unknown) {
    console.error("Could not create and deliver the updated Accountant request notification:", notificationError);
  }

  return Response.json({ data }, { headers: { "Cache-Control": "no-store" } });
}

export async function DELETE(request: Request) {
  const authResult = await getWorkspaceTeamContext(request, true);
  if ("response" in authResult) return authResult.response;
  const { adminClient, managerId, user } = authResult.context;
  if (managerId !== user.id) {
    return Response.json({ error: "Only the workspace manager can cancel Accountant requests." }, { status: 403 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  if (!isRecord(payload) || typeof payload.id !== "string" || !uuidPattern.test(payload.id)) {
    return Response.json({ error: "A valid request ID is required." }, { status: 400 });
  }

  const { data, error } = await adminClient
    .from("accountant_document_requests")
    .update({ status: "cancelled", updated_at: new Date().toISOString() })
    .eq("id", payload.id)
    .eq("manager_id", managerId)
    .eq("status", "pending")
    .select("id")
    .maybeSingle();
  if (error) return databaseErrorResponse("cancel", error);
  if (!data) return Response.json({ error: "Only a pending request in this workspace can be cancelled." }, { status: 409 });
  return Response.json({ data }, { headers: { "Cache-Control": "no-store" } });
}
