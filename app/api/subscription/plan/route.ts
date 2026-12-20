import { getRequestAuthContext } from "@/lib/manager-auth-server";

export async function GET(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, role, workspaceManagerId } = authResult.context;
  if (role !== "manager" && role !== "accountant") {
    return Response.json({ error: "An authorized workspace account is required." }, { status: 403 });
  }
  if (!workspaceManagerId) {
    return Response.json({ error: "Choose a workspace before checking its subscription." }, { status: 409 });
  }

  const now = new Date().toISOString();
  const { data, error } = await adminClient
    .from("workspace_subscriptions")
    .select("plan, expires_at, is_trial")
    .eq("manager_id", workspaceManagerId)
    .eq("is_active", true)
    .gt("expires_at", now)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    console.error("Could not load the authenticated workspace subscription:", error);
    return Response.json({ error: "Could not load the workspace subscription." }, { status: 500 });
  }

  let trialExpired = false;
  if (!data) {
    const { data: expiredTrial, error: trialError } = await adminClient
      .from("workspace_subscriptions")
      .select("checkout_id")
      .eq("manager_id", workspaceManagerId)
      .eq("is_trial", true)
      .lte("expires_at", now)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (trialError) {
      console.error("Could not check for an expired workspace trial:", trialError);
      return Response.json({ error: "Could not load the workspace subscription." }, { status: 500 });
    }
    trialExpired = Boolean(expiredTrial);
  }

  return Response.json(
    {
      plan: data?.plan === "starter" || data?.plan === "pro" ? data.plan : "free",
      expiresAt: data?.expires_at ?? null,
      isTrial: data?.is_trial === true,
      trialExpired,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
