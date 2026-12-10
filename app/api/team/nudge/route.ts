import { checkRateLimit } from "@/lib/rate-limit";
import { getWorkspaceTeamContext } from "@/lib/workspace-team-server";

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
  if (!message || message.length > 500) {
    return Response.json({ error: "Enter a nudge of 1 to 500 characters." }, { status: 400 });
  }

  const { data: members, error: membersError } = await adminClient
    .from("workspace_members")
    .select("user_id")
    .eq("manager_id", managerId)
    .limit(100);
  if (membersError) {
    console.error("Could not load accountants for a workspace nudge:", membersError);
    return Response.json({ error: "Could not load workspace accountants." }, { status: 500 });
  }
  if (!members?.length) {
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
  const { data, error } = await adminClient
    .from("workspace_notifications")
    .insert(members.map((member) => ({
      manager_id: managerId,
      recipient_id: member.user_id,
      sender_id: user.id,
      type: "nudge",
      title: `Nudge from ${managerName}`,
      message,
    })))
    .select("id");
  if (error) {
    console.error("Could not send workspace accountant nudges:", error);
    return Response.json({ error: "Could not send the nudge to workspace accountants." }, { status: 500 });
  }

  return Response.json({ data: { sentCount: data?.length ?? 0 } }, { status: 201 });
}
