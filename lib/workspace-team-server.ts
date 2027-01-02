import type { SupabaseClient, User } from "@supabase/supabase-js";
import { getRequestAuthContext } from "@/lib/manager-auth-server";

export type WorkspaceTeamContext = {
  adminClient: SupabaseClient;
  user: User;
  role: "manager" | "accountant";
  managerId: string;
};

export type WorkspaceTeamContextResult =
  | { response: Response }
  | { context: WorkspaceTeamContext };

export type MatchingAccountantClient = {
  id: number | string;
  name: string | null;
  company_name: string | null;
  email: string | null;
  document_set: string | null;
  created_at: string;
};

export async function findAccountantWorkspaceClients(
  adminClient: SupabaseClient,
  managerId: string,
  accountantId: string,
  userEmail: string | undefined,
  emailConfirmedAt: string | null | undefined,
): Promise<MatchingAccountantClient[]> {
  const normalizedEmail = emailConfirmedAt ? userEmail?.trim().toLowerCase() ?? "" : "";
  const [emailMatchesResult, requestsResult, membersResult] = await Promise.all([
    normalizedEmail
      ? adminClient
        .from("clients")
        .select("id, name, company_name, email, document_set, created_at")
        .eq("manager_id", managerId)
        .ilike("email", `%${normalizedEmail.replace(/[\\%_]/g, "\\$&")}%`)
        .order("created_at", { ascending: false })
        .limit(50)
      : Promise.resolve({ data: [], error: null }),
    adminClient
      .from("accountant_document_requests")
      .select("client_id")
      .eq("manager_id", managerId)
      .eq("accountant_id", accountantId)
      .not("client_id", "is", null)
      .limit(1000),
    adminClient
      .from("workspace_members")
      .select("user_id")
      .eq("manager_id", managerId)
      .eq("role", "accountant")
      .limit(2),
  ]);
  if (emailMatchesResult.error) throw emailMatchesResult.error;
  if (requestsResult.error) throw requestsResult.error;
  if (membersResult.error) throw membersResult.error;

  const isOnlyConnectedAccountant = membersResult.data?.length === 1
    && membersResult.data[0].user_id === accountantId;
  let assignedClients: MatchingAccountantClient[] = [];
  let assignedClientsError: { code?: string; message: string } | null = null;
  if (isOnlyConnectedAccountant) {
    const result = await adminClient
      .from("clients")
      .select("id, name, company_name, email, document_set, created_at")
      .eq("manager_id", managerId)
      .order("created_at", { ascending: false })
      .limit(1000);
    assignedClients = (result.data ?? []) as MatchingAccountantClient[];
    assignedClientsError = result.error;
  } else {
    const assignedClientIds = Array.from(new Set(
      (requestsResult.data ?? [])
        .map((request) => request.client_id)
        .filter((clientId): clientId is string | number => clientId !== null),
    ));
    if (assignedClientIds.length > 0) {
      const result = await adminClient
        .from("clients")
        .select("id, name, company_name, email, document_set, created_at")
        .eq("manager_id", managerId)
        .in("id", assignedClientIds)
        .order("created_at", { ascending: false })
        .limit(1000);
      assignedClients = (result.data ?? []) as MatchingAccountantClient[];
      assignedClientsError = result.error;
    }
  }
  if (assignedClientsError) {
    throw assignedClientsError;
  }

  const assignedClientIds = new Set(
    (requestsResult.data ?? []).map((request) => String(request.client_id)),
  );
  const clientsById = new Map<string, MatchingAccountantClient>();
  for (const client of [
    ...(emailMatchesResult.data ?? []),
    ...assignedClients,
  ] as MatchingAccountantClient[]) {
    clientsById.set(String(client.id), client);
  }
  return Array.from(clientsById.values())
    .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at))
    .filter((client) =>
      (normalizedEmail !== ""
        && typeof client.email === "string"
        && client.email.trim().toLowerCase() === normalizedEmail)
      || assignedClientIds.has(String(client.id))
      || isOnlyConnectedAccountant
    );
}

export async function ensureClientConversationId(
  adminClient: SupabaseClient,
  managerId: string,
  clientId: number | string,
): Promise<string> {
  const { data: existing, error: selectError } = await adminClient
    .from("conversations")
    .select("id")
    .eq("manager_id", managerId)
    .eq("client_id", clientId)
    .maybeSingle();
  if (selectError) throw selectError;
  if (existing?.id) return String(existing.id);

  const { data: created, error: insertError } = await adminClient
    .from("conversations")
    .insert({ manager_id: managerId, client_id: clientId })
    .select("id")
    .single();
  if (insertError || !created?.id) {
    throw insertError ?? new Error("Could not create the client conversation.");
  }
  return String(created.id);
}

export async function getWorkspaceTeamContext(
  request: Request,
  requireManager = false,
): Promise<WorkspaceTeamContextResult> {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult && authResult.response) return { response: authResult.response };
  if (!("context" in authResult)) {
    return { response: Response.json({ error: "Could not verify access." }, { status: 500 }) };
  }

  const { role, workspaceManagerId, adminClient, user } = authResult.context;
  if (role !== "manager" && role !== "accountant") {
    return {
      response: Response.json({ error: "An authorized workspace account is required." }, { status: 403 }),
    };
  }
  if (requireManager && role !== "manager") {
    return {
      response: Response.json({ error: "Only the workspace manager can do that." }, { status: 403 }),
    };
  }
  if (!workspaceManagerId) {
    return {
      response: Response.json({ error: "Join a manager workspace before accessing team data." }, { status: 409 }),
    };
  }

  return {
    context: {
      adminClient,
      user,
      role,
      managerId: workspaceManagerId,
    } satisfies WorkspaceTeamContext,
  };
}
