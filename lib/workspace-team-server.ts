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

export async function findMatchingClientsForAccountant(
  adminClient: SupabaseClient,
  managerId: string,
  userEmail: string | undefined,
  emailConfirmedAt: string | null | undefined,
): Promise<MatchingAccountantClient[]> {
  if (!userEmail || !emailConfirmedAt) return [];
  const normalizedEmail = userEmail.trim().toLowerCase();
  if (!normalizedEmail) return [];

  const emailPattern = normalizedEmail.replace(/[\\%_]/g, "\\$&");
  const { data, error } = await adminClient
    .from("clients")
    .select("id, name, company_name, email, document_set, created_at")
    .eq("manager_id", managerId)
    .ilike("email", `%${emailPattern}%`)
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) {
    throw error;
  }

  return ((data ?? []) as MatchingAccountantClient[]).filter((client) =>
    typeof client.email === "string" && client.email.trim().toLowerCase() === normalizedEmail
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
