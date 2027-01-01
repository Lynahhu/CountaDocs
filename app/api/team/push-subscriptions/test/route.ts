import { WebPushError, sendNotification, type PushSubscription } from "web-push";
import { checkRateLimit } from "@/lib/rate-limit";
import { getWebPushPublicKey } from "@/lib/workspace-push";
import { getWorkspaceTeamContext } from "@/lib/workspace-team-server";

type PushSubscriptionRow = {
  id: string;
  role: "manager" | "accountant";
  endpoint: string;
  p256dh: string;
  auth: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getPushEndpointOrigin(endpoint: string) {
  try {
    return new URL(endpoint).origin;
  } catch {
    return null;
  }
}

export async function POST(request: Request) {
  const authResult = await getWorkspaceTeamContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, managerId, role, user } = authResult.context;
  const rate = checkRateLimit("workspace-push-test", user.id, 3, 10 * 60 * 1000);
  if (!rate.allowed) {
    return Response.json(
      { error: "Too many test notifications. Try again later." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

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
  const endpoint = isRecord(payload) && typeof payload.endpoint === "string"
    ? payload.endpoint.trim()
    : "";
  if (!endpoint || endpoint.length > 2048 || !endpoint.startsWith("https://")) {
    return Response.json({ error: "A valid browser push endpoint is required." }, { status: 400 });
  }

  let preferenceEnabled = false;
  if (role === "accountant") {
    const { data: membership, error } = await adminClient
      .from("workspace_members")
      .select("push_enabled")
      .eq("manager_id", managerId)
      .eq("user_id", user.id)
      .eq("role", "accountant")
      .maybeSingle();
    if (error) {
      console.error("Could not verify the Accountant's Push alerts preference for a test:", error);
      return Response.json({ error: "Could not verify the Push alerts preference." }, { status: 500 });
    }
    preferenceEnabled = membership?.push_enabled === true;
  } else {
    const { data: manager, error } = await adminClient
      .from("managers")
      .select("push_enabled")
      .eq("user_id", user.id)
      .maybeSingle();
    if (error) {
      console.error("Could not verify the Manager's Push alerts preference for a test:", error);
      return Response.json({ error: "Could not verify the Push alerts preference." }, { status: 500 });
    }
    preferenceEnabled = manager?.push_enabled === true;
  }
  if (!preferenceEnabled) {
    return Response.json({ error: "Turn on Push alerts before sending a test notification." }, { status: 409 });
  }

  const { data: row, error: subscriptionError } = await adminClient
    .from("workspace_push_subscriptions")
    .select("id, role, endpoint, p256dh, auth")
    .eq("manager_id", managerId)
    .eq("user_id", user.id)
    .eq("role", role)
    .eq("endpoint", endpoint)
    .maybeSingle();
  if (subscriptionError) {
    console.error("Could not load the current device's push subscription for a test:", subscriptionError);
    return Response.json({ error: "Could not load this device's push subscription." }, { status: 500 });
  }
  if (!row) {
    return Response.json({ error: "This device's push subscription is not saved for the workspace." }, { status: 409 });
  }

  const subscription = row as PushSubscriptionRow;
  const browserSubscription: PushSubscription = {
    endpoint: subscription.endpoint,
    keys: { p256dh: subscription.p256dh, auth: subscription.auth },
  };
  try {
    const pushResult = await sendNotification(browserSubscription, JSON.stringify({
      title: "CountaDocs test notification",
      body: "This device can receive workspace push alerts.",
      url: role === "accountant"
        ? `/accountant?workspaceId=${encodeURIComponent(managerId)}`
        : "/",
      tag: `workspace-push-test-${Date.now()}`,
    }), { TTL: 60, urgency: "normal", timeout: 10_000 });
    console.info("Workspace Web Push test accepted by provider:", {
      managerId,
      recipientId: user.id,
      endpointOrigin: getPushEndpointOrigin(subscription.endpoint),
      statusCode: pushResult.statusCode,
    });
    return Response.json({ sent: true, providerStatusCode: pushResult.statusCode });
  } catch (pushError: unknown) {
    const statusCode = pushError instanceof WebPushError ? pushError.statusCode : null;
    const message = pushError instanceof Error ? pushError.message : String(pushError);
    const responseBody = pushError instanceof WebPushError
      ? String(pushError.body).slice(0, 500)
      : null;
    if (pushError instanceof WebPushError && (statusCode === 404 || statusCode === 410)) {
      const { error } = await adminClient
        .from("workspace_push_subscriptions")
        .delete()
        .eq("manager_id", managerId)
        .eq("user_id", user.id)
        .eq("endpoint", subscription.endpoint);
      if (error) console.error("Could not remove the expired subscription after a test:", error);
    }
    console.error("Workspace Web Push test delivery failed:", {
      managerId,
      recipientId: user.id,
      endpointOrigin: getPushEndpointOrigin(subscription.endpoint),
      statusCode,
      message,
      responseBody,
    });
    return Response.json({
      error: statusCode
        ? `Push delivery failed (HTTP ${statusCode}): ${message}`
        : `Push delivery failed: ${message}`,
      providerStatusCode: statusCode,
      providerResponseBody: responseBody,
    }, { status: 502 });
  }
}
