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
