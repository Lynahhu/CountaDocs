import { getRequestAuthContext } from "@/lib/manager-auth-server";
import {
  getConnectedAccountantWorkspaceAccess,
  getOrCreatePermanentWorkspaceCode,
  isMissingColumnError,
} from "@/lib/workspace-access-server";

const accountantBucketName = "accountant-private-documents";
const clientBucketName = "client-documents";

function databaseErrorResponse(operation: string, error: { code?: string; message: string }) {
  console.error(`Could not ${operation} connected accountant requests:`, error);
  return Response.json(
    { error: `Could not ${operation} connected workspace data${error.code ? ` (${error.code})` : ""}.` },
    { status: 500 },
  );
}

export async function GET(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, user, role, roles, workspaceManagerId, workspaces } = authResult.context;
  const isDevManagerPreview = process.env.NODE_ENV === "development" && roles.includes("manager");
  if (role !== "accountant" && !isDevManagerPreview) {
    return Response.json({ error: "An Accountant account is required." }, { status: 403 });
  }
  if (!workspaceManagerId) {
    return Response.json({
      data: {
        clientRequests: [],
        clientDocuments: [],
        accountantDocuments: [],
        workspaceAccess: null,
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

  const membership = workspaces.find((workspace) => workspace.managerId === workspaceManagerId);
  if (role === "accountant" && !isDevManagerPreview && !membership?.hasTeamAccess) {
    return Response.json(
      { error: "This Accountant workspace does not have active team access." },
      { status: 402 },
    );
  }

  const [
    managerResult,
    profileResult,
    clientsResult,
    sharedRequestsResult,
    accountantDocsInitial,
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
      .from("clients")
      .select("id, name, company_name, document_set, requests, deadline_at, created_at")
      .eq("manager_id", workspaceManagerId)
      .order("created_at", { ascending: false })
      .limit(100),
    adminClient
      .from("workspace_document_requests")
      .select("id, document_type, label, description, status, sort_order")
      .eq("manager_id", workspaceManagerId)
      .eq("is_enabled", true)
      .order("sort_order", { ascending: true }),
    adminClient
      .from("accountant_private_documents")
      .select("id, document_type, storage_path, file_name, mime_type, size_bytes, created_at, manager_id, client_id")
      .eq("accountant_id", user.id)
      .order("created_at", { ascending: false })
      .limit(100),
    role === "accountant"
      ? getConnectedAccountantWorkspaceAccess(adminClient, workspaceManagerId, user.id, user.email)
      : getOrCreatePermanentWorkspaceCode(adminClient, workspaceManagerId),
  ]);

  if (managerResult.error) return databaseErrorResponse("load workspace info for", managerResult.error);
  if (profileResult.error) return databaseErrorResponse("load profile for", profileResult.error);
  if (clientsResult.error && !isMissingColumnError(clientsResult.error)) {
    return databaseErrorResponse("load client requests for", clientsResult.error);
  }
  if (sharedRequestsResult.error && !isMissingColumnError(sharedRequestsResult.error)) {
    return databaseErrorResponse("load shared document requests for", sharedRequestsResult.error);
  }

  const resolvedClients = clientsResult.error && isMissingColumnError(clientsResult.error)
    ? (await adminClient
      .from("clients")
      .select("id, name, company_name, document_set, requests, created_at")
      .eq("manager_id", workspaceManagerId)
      .order("created_at", { ascending: false })
      .limit(100)).data ?? []
    : clientsResult.data ?? [];

  let sharedRequests = (sharedRequestsResult.data ?? []).map((request) => ({
    id: String(request.id),
    document_type: request.document_type,
    label: request.label,
    description: request.description,
    status: request.status,
    sort_order: request.sort_order,
  }));
  if (sharedRequestsResult.error && isMissingColumnError(sharedRequestsResult.error)) {
    const fallbackTypes = await adminClient
      .from("workspace_document_types")
      .select("value, label, description, created_at")
      .eq("manager_id", workspaceManagerId)
      .eq("is_enabled", true)
      .order("created_at", { ascending: true });
    if (!fallbackTypes.error) {
      sharedRequests = (fallbackTypes.data ?? []).map((type, index) => ({
        id: `${workspaceManagerId}:${type.value}`,
        document_type: type.value,
        label: type.label,
        description: type.description,
        status: "pending",
        sort_order: index,
      }));
    }
  }

  let accountantDocRows = accountantDocsInitial.data ?? [];
  if (accountantDocsInitial.error) {
    if (isMissingColumnError(accountantDocsInitial.error)) {
      const fallbackDocs = await adminClient
        .from("accountant_private_documents")
        .select("id, document_type, storage_path, file_name, mime_type, size_bytes, created_at")
        .eq("accountant_id", user.id)
        .order("created_at", { ascending: false })
        .limit(100);
      if (fallbackDocs.error) return databaseErrorResponse("load accountant documents for", fallbackDocs.error);
      accountantDocRows = (fallbackDocs.data ?? []).map((doc) => ({ ...doc, manager_id: null, client_id: null }));
    } else {
      return databaseErrorResponse("load accountant documents for", accountantDocsInitial.error);
    }
  }

  const scopedAccountantDocs = accountantDocRows.filter((doc) =>
    typeof doc.manager_id === "string" && doc.manager_id === workspaceManagerId
  );

  const clientIds = resolvedClients.map((client) => client.id);
  let clientDocRows: Array<{
    id: string;
    client_id: string | number;
    storage_path: string;
    file_name: string;
    mime_type: string;
    size_bytes: number | string;
    category?: string | null;
    created_at: string;
  }> = [];
  if (clientIds.length > 0) {
    const clientDocsInitial = await adminClient
      .from("client_documents")
      .select("id, client_id, storage_path, file_name, mime_type, size_bytes, category, created_at")
      .in("client_id", clientIds)
      .order("created_at", { ascending: false })
      .limit(200);
    if (!clientDocsInitial.error) {
      clientDocRows = clientDocsInitial.data ?? [];
    } else if (isMissingColumnError(clientDocsInitial.error)) {
      const clientDocsFallback = await adminClient
        .from("client_documents")
        .select("id, client_id, storage_path, file_name, mime_type, size_bytes, created_at")
        .in("client_id", clientIds)
        .order("created_at", { ascending: false })
        .limit(200);
      if (!clientDocsFallback.error) clientDocRows = clientDocsFallback.data ?? [];
    }
  }

  const [signedAccountantDocs, signedClientDocs] = await Promise.all([
    Promise.all(scopedAccountantDocs.map(async (doc) => {
      const { data } = await adminClient.storage
        .from(accountantBucketName)
        .createSignedUrl(doc.storage_path, 300);
      return {
        id: doc.id,
        document_type: doc.document_type,
        file_name: doc.file_name,
        mime_type: doc.mime_type,
        size_bytes: Number(doc.size_bytes),
        created_at: doc.created_at,
        client_id: doc.client_id ?? null,
        signed_url: data?.signedUrl,
      };
    })),
    Promise.all(clientDocRows.map(async (doc) => {
      const { data } = await adminClient.storage
        .from(clientBucketName)
        .createSignedUrl(doc.storage_path, 300);
      return {
        id: doc.id,
        client_id: String(doc.client_id),
        file_name: doc.file_name,
        mime_type: doc.mime_type,
        size_bytes: Number(doc.size_bytes),
        category: doc.category ?? "other",
        created_at: doc.created_at,
        signed_url: data?.signedUrl,
      };
    })),
  ]);

  const normalizedAccess = "accessCode" in workspaceAccess
    ? workspaceAccess
    : {
      accessCode: workspaceAccess.code,
      qrCode: workspaceAccess.qrCode,
      publicWorkspaceId: workspaceAccess.publicWorkspaceId,
    };

  return Response.json({
    data: {
      sharedDocumentRequests: sharedRequests,
      clientRequests: resolvedClients.map((client) => ({
        id: String(client.id),
        name: client.name,
        company_name: client.company_name,
        document_set: client.document_set,
        requests: client.requests,
        deadline_at: "deadline_at" in client ? client.deadline_at ?? null : null,
      })),
      clientDocuments: signedClientDocs,
      accountantDocuments: signedAccountantDocs,
      workspaceAccess: normalizedAccess,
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
