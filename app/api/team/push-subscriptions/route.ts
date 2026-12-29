import { getWorkspaceTeamContext } from "@/lib/workspace-team-server";
import { getWebPushPublicKey } from "@/lib/workspace-push";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAllowedPushEndpoint(value: string) {
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    return url.protocol === "https:"
      && (
        hostname === "fcm.googleapis.com"
        || hostname === "push.services.mozilla.com"
        || hostname === "updates.push.services.mozilla.com"
        || hostname === "push.apple.com"
        || hostname === "web.push.apple.com"
        || hostname === "push.services.opera.com"
        || hostname === "notify.windows.com"
        || hostname.endsWith(".notify.windows.com")
      );
  } catch {
    return false;
  }
}

function getPushSubscription(value: unknown) {
  if (!isRecord(value) || !isRecord(value.keys)) return null;
  const { endpoint, keys } = value;
  if (
    typeof endpoint !== "string"
    || endpoint.length < 1
    || endpoint.length > 2048
    || !isAllowedPushEndpoint(endpoint)
    || typeof keys.p256dh !== "string"
    || keys.p256dh.length < 20
    || keys.p256dh.length > 256
    || typeof keys.auth !== "string"
    || keys.auth.length < 10
    || keys.auth.length > 128
  ) {
    return null;
  }
  return { endpoint, p256dh: keys.p256dh, auth: keys.auth };
}

export async function GET(request: Request) {
  const authResult = await getWorkspaceTeamContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, managerId, user } = authResult.context;
  const [{ data, error }, publicKey] = await Promise.all([
    adminClient
      .from("workspace_push_subscriptions")
      .select("endpoint")
      .eq("manager_id", managerId)
      .eq("user_id", user.id)
      .limit(100)
      .abortSignal(AbortSignal.timeout(15_000)),
    Promise.resolve(getWebPushPublicKey()),
  ]);
  if (error) {
    console.error("Could not check the workspace push notification setting:", error);
    return Response.json({ error: "Could not load push notification settings." }, { status: 500 });
  }

  return Response.json({
    pushAvailable: Boolean(publicKey),
    vapidPublicKey: publicKey,
    endpoints: (data ?? []).map((subscription) => subscription.endpoint),
  }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const authResult = await getWorkspaceTeamContext(request);
  if ("response" in authResult) return authResult.response;

  const publicKey = getWebPushPublicKey();
  if (!publicKey) {
    return Response.json({ error: "Web Push is not configured on the server yet." }, { status: 503 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  const subscription = isRecord(payload) ? getPushSubscription(payload.subscription) : null;
  if (!subscription) {
    return Response.json({ error: "The browser push subscription is invalid." }, { status: 400 });
  }

  const { adminClient, managerId, user } = authResult.context;
  const { error } = await adminClient
    .from("workspace_push_subscriptions")
    .upsert({
      manager_id: managerId,
      user_id: user.id,
      ...subscription,
      updated_at: new Date().toISOString(),
    }, { onConflict: "endpoint,manager_id" });
  if (error) {
    console.error("Could not save a workspace push subscription:", error);
    return Response.json({ error: "Could not enable push notifications for this workspace." }, { status: 500 });
  }

  return Response.json({ enabled: true }, { status: 201 });
}

export async function DELETE(request: Request) {
  const authResult = await getWorkspaceTeamContext(request);
  if ("response" in authResult) return authResult.response;

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  const endpoint = isRecord(payload) && typeof payload.endpoint === "string" ? payload.endpoint : "";
  if (endpoint.length > 2048 || !isAllowedPushEndpoint(endpoint)) {
    return Response.json({ error: "A valid browser push endpoint is required." }, { status: 400 });
  }

  const { adminClient, managerId, user } = authResult.context;
  const { error } = await adminClient
    .from("workspace_push_subscriptions")
    .delete()
    .eq("manager_id", managerId)
    .eq("user_id", user.id)
    .eq("endpoint", endpoint);
  if (error) {
    console.error("Could not disable workspace push notifications:", error);
    return Response.json({ error: "Could not disable push notifications for this workspace." }, { status: 500 });
  }
  return Response.json({ enabled: false });
}
