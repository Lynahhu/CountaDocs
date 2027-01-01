import { getRequestAuthContext } from "@/lib/manager-auth-server";
import {
  getConnectedAccountantWorkspaceAccess,
  getOrCreateAccountantWorkspaceAccess,
  isMissingColumnError,
} from "@/lib/workspace-access-server";
import { unstable_rethrow } from "next/navigation";

const accountantBucketName = "accountant-private-documents";

function databaseErrorResponse(operation: string, error: { code?: string; message: string }) {
  console.error(`Could not ${operation} connected accountant requests:`, error);
  return Response.json(
    { error: `Could not ${operation} connected workspace data${error.code ? ` (${error.code})` : ""}.` },
    { status: 500 },
  );
}

async function loadAccountantRequests(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, user, role, workspaceManagerId, workspaces } = authResult.context;
  if (role !== "accountant") {
    return Response.json({ error: "An Accountant account is required." }, { status: 403 });
  }
  if (!workspaceManagerId) {
    let workspaceAccess: Awaited<ReturnType<typeof getOrCreateAccountantWorkspaceAccess>>;
    try {
      workspaceAccess = await getOrCreateAccountantWorkspaceAccess(adminClient, user.id);
    } catch (error: unknown) {
      console.error("Could not load Accountant connection credentials:", error);
      return Response.json({ error: "Could not load Accountant connection credentials." }, { status: 500 });
    }
    return Response.json({
      data: {
        sharedDocumentRequests: [],
        accountantRequests: [],
        clientRequests: [],
        clientDocuments: [],
        accountantDocuments: [],
        workspaceAccess,
        workspaceName: "",
        userProfile: {
          fullName: typeof user.user_metadata?.full_name === "string"
            ? user.user_metadata.full_name
            : user.email?.split("@")[0] || "Accountant",
          email: user.email ?? "",
          recoveryPhone: typeof user.user_metadata?.recovery_phone === "string"
            ? user.user_metadata.recovery_phone
            : "",
        },
      },
    }, { headers: { "Cache-Control": "no-store" } });
  }

  const membership = workspaces.find((workspace) =>
    workspace.managerId === workspaceManagerId && workspace.role === "accountant"
  );
  if (!membership?.hasTeamAccess) {
    return Response.json(
      { error: "This Accountant workspace does not have active team access." },
      { status: 402 },
    );
  }

  const [
    managerResult,
    profileResult,
    sharedRequestsResult,
    documentAssignmentsResult,
    accountantDocsInitial,
    accountantRequestsResult,
    workspaceAccess,
  ] = await Promise.all([
    adminClient
      .from("managers")
      .select("name")
      .eq("user_id", workspaceManagerId)
      .maybeSingle(),
    adminClient
      .from("profiles")
      .select("full_name")
      .eq("id", user.id)
      .maybeSingle(),
    adminClient
      .from("workspace_document_requests")
      .select("id, document_type, label, description, status, sort_order")
      .eq("manager_id", workspaceManagerId)
      .eq("is_enabled", true)
      .neq("document_type", "other")
      .order("sort_order", { ascending: true }),
    adminClient
      .from("accountant_document_request_assignments")
      .select("document_type")
      .eq("manager_id", workspaceManagerId)
      .eq("accountant_id", user.id),
    adminClient
      .from("accountant_private_documents")
      .select("id, document_type, storage_path, file_name, mime_type, size_bytes, created_at, manager_id, client_id, accountant_request_id, request_id, submission_status")
      .eq("accountant_id", user.id)
      .eq("manager_id", workspaceManagerId)
      .order("created_at", { ascending: false })
      .limit(100),
    adminClient
      .from("accountant_document_requests")
      .select("id, manager_id, accountant_id, client_id, document_type, label, description, required_document_count, deadline_at, status, submitted_at, created_at")
      .eq("manager_id", workspaceManagerId)
      .eq("accountant_id", user.id)
      .order("created_at", { ascending: false })
      .limit(200),
    getConnectedAccountantWorkspaceAccess(adminClient, workspaceManagerId),
  ]);

  if (managerResult.error) return databaseErrorResponse("load workspace info for", managerResult.error);
  if (profileResult.error) return databaseErrorResponse("load profile for", profileResult.error);
  if (sharedRequestsResult.error && !isMissingColumnError(sharedRequestsResult.error)) {
    return databaseErrorResponse("load shared document requests for", sharedRequestsResult.error);
  }
  if (documentAssignmentsResult.error) {
    return databaseErrorResponse("load assigned document requests for", documentAssignmentsResult.error);
  }
  if (accountantRequestsResult.error) {
    return databaseErrorResponse("load Accountant-specific requests for", accountantRequestsResult.error);
  }

  const linkedClientIds = Array.from(new Set(
    (accountantRequestsResult.data ?? [])
      .map((request) => request.client_id)
      .filter((clientId): clientId is number => typeof clientId === "number"),
  ));
  const linkedClientsResult = linkedClientIds.length > 0
    ? await adminClient
      .from("clients")
      .select("id, name, company_name")
      .eq("manager_id", workspaceManagerId)
      .in("id", linkedClientIds)
    : { data: [], error: null };
  if (linkedClientsResult.error) {
    return databaseErrorResponse("load clients linked to Accountant requests for", linkedClientsResult.error);
  }
  const clientById = new Map((linkedClientsResult.data ?? []).map((client) => [client.id, client]));

  const assignedTypes = new Set((documentAssignmentsResult.data ?? []).map((assignment) => assignment.document_type));
  const sharedRequests = (sharedRequestsResult.data ?? [])
    .filter((request) =>
      request.document_type !== "other"
      && request.label.trim().toLocaleLowerCase() !== "other"
      && assignedTypes.has(request.document_type)
    )
    .map((request) => ({
    id: String(request.id),
    document_type: request.document_type,
    label: request.label,
    description: request.description,
    status: request.status,
    sort_order: request.sort_order,
  }));

  let accountantDocRows = accountantDocsInitial.data ?? [];
  if (accountantDocsInitial.error) {
    if (isMissingColumnError(accountantDocsInitial.error)) {
      const fallbackDocs = await adminClient
        .from("accountant_private_documents")
        .select("id, document_type, storage_path, file_name, mime_type, size_bytes, created_at")
        .eq("accountant_id", user.id)
        .eq("manager_id", workspaceManagerId)
        .order("created_at", { ascending: false })
        .limit(100);
      if (fallbackDocs.error) return databaseErrorResponse("load accountant documents for", fallbackDocs.error);
      accountantDocRows = (fallbackDocs.data ?? []).map((doc) => ({
        ...doc,
        manager_id: workspaceManagerId,
        client_id: null,
        accountant_request_id: null,
        request_id: null,
        submission_status: "submitted",
      }));
    } else {
      return databaseErrorResponse("load accountant documents for", accountantDocsInitial.error);
    }
  }

  const scopedAccountantDocs = accountantDocRows.filter((doc) =>
    doc.manager_id === workspaceManagerId
  );
  const signedAccountantDocs = await Promise.all(scopedAccountantDocs.map(async (doc) => {
    const { data, error } = await adminClient.storage
      .from(accountantBucketName)
      .createSignedUrl(doc.storage_path, 300);
    if (error) throw error;
    return {
      id: doc.id,
      document_type: doc.document_type,
      file_name: doc.file_name,
      mime_type: doc.mime_type,
      size_bytes: Number(doc.size_bytes),
      created_at: doc.created_at,
      client_id: doc.client_id ?? null,
      accountant_request_id: doc.accountant_request_id ?? null,
      request_id: doc.request_id ?? null,
      submission_status: doc.submission_status ?? "submitted",
      signed_url: data.signedUrl,
    };
  }));
  const uploadedAtByRequestId = new Map<string, string>();
  for (const document of signedAccountantDocs) {
    const requestId = document.accountant_request_id;
    const currentFirstUpload = requestId ? uploadedAtByRequestId.get(requestId) : null;
    if (requestId && (!currentFirstUpload || Date.parse(document.created_at) < Date.parse(currentFirstUpload))) {
      uploadedAtByRequestId.set(requestId, document.created_at);
    }
  }
  const requestUpdates = (accountantRequestsResult.data ?? [])
    .filter((request) => {
      if (request.status === "cancelled") return false;
      const submittedAt = uploadedAtByRequestId.get(request.id) ?? null;
      return request.required_document_count !== 1
        || request.status !== (submittedAt ? "submitted" : "pending")
        || request.submitted_at !== submittedAt;
    })
    .map((request) => {
      const submittedAt = uploadedAtByRequestId.get(request.id) ?? null;
      return adminClient
        .from("accountant_document_requests")
        .update({
          required_document_count: 1,
          status: submittedAt ? "submitted" : "pending",
          submitted_at: submittedAt,
          updated_at: new Date().toISOString(),
        })
        .eq("id", request.id)
        .eq("manager_id", workspaceManagerId)
        .eq("accountant_id", user.id);
    });
  const requestUpdateResults = await Promise.all(requestUpdates);
  const failedRequestUpdate = requestUpdateResults.find((result) => result.error);
  if (failedRequestUpdate?.error) {
    return databaseErrorResponse("synchronize Accountant request completion for", failedRequestUpdate.error);
  }

  const persistedAccountantRequests = (accountantRequestsResult.data ?? [])
    .filter((request) =>
      request.document_type !== "other"
      && request.label.trim().toLocaleLowerCase() !== "other"
    )
    .map((request) => {
    const client = request.client_id ? clientById.get(request.client_id) : null;
    return {
      id: request.id,
      document_type: request.document_type,
      label: request.label,
      description: request.description,
      client_id: request.client_id,
      client_name: client?.name ?? null,
      client_company_name: client?.company_name ?? null,
      deadline_at: request.deadline_at,
      status: uploadedAtByRequestId.has(request.id) ? "submitted" : request.status,
      submitted_at: uploadedAtByRequestId.get(request.id) ?? request.submitted_at,
      created_at: request.created_at,
    };
  });
  const accountantRequests = persistedAccountantRequests;
  const clientRequests = accountantRequests.map((request) => ({
    id: request.id,
    name: request.client_name || "Workspace",
    company_name: request.client_company_name || "",
    document_set: request.label,
    requests: 1,
    deadline_at: request.deadline_at,
  }));

  return Response.json({
    data: {
      sharedDocumentRequests: sharedRequests,
      accountantRequests,
      clientRequests,
      clientDocuments: [],
      accountantDocuments: signedAccountantDocs,
      workspaceAccess,
      workspaceName: managerResult.data?.name || membership?.name || "Accounting workspace",
      userProfile: {
        fullName: profileResult.data?.full_name
          || (typeof user.user_metadata?.full_name === "string" ? user.user_metadata.full_name : "")
          || user.email?.split("@")[0]
          || "Accountant",
        email: user.email ?? "",
        recoveryPhone: typeof user.user_metadata?.recovery_phone === "string"
          ? user.user_metadata.recovery_phone
          : "",
      },
    },
  }, { headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  try {
    return await loadAccountantRequests(request);
  } catch (error: unknown) {
    unstable_rethrow(error);
    console.error("Could not load connected accountant requests:", error);
    return Response.json({ error: "Could not load connected workspace data." }, { status: 500 });
  }
}
