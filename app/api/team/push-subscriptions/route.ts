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

  const { adminClient, managerId, user, role } = authResult.context;
  const browserEndpoint = request.headers.get("x-push-endpoint")?.trim() ?? "";
  if (browserEndpoint && !isAllowedPushEndpoint(browserEndpoint)) {
    return Response.json({ error: "The browser push endpoint is invalid." }, { status: 400 });
  }
  const [{ data, error }, publicKey] = await Promise.all([
    adminClient
      .from("workspace_push_subscriptions")
      .select("endpoint")
      .eq("manager_id", managerId)
      .eq("user_id", user.id)
      .eq("role", role)
      .limit(100)
      .abortSignal(AbortSignal.timeout(15_000)),
    Promise.resolve(getWebPushPublicKey()),
  ]);
  if (error) {
    console.error("Could not check the workspace push notification setting:", error);
    return Response.json({
      error: `Could not load push notification settings: ${error.message}`,
      errorCode: error.code,
    }, { status: 500 });
  }

  let endpointKnown = false;
  if (browserEndpoint) {
    const { data: matchingSubscription, error: endpointError } = await adminClient
      .from("workspace_push_subscriptions")
      .select("id")
      .eq("endpoint", browserEndpoint)
      .limit(1)
      .abortSignal(AbortSignal.timeout(10_000));
    if (endpointError) {
      console.error("Could not check whether the browser push endpoint is still registered:", endpointError);
      return Response.json({
        error: `Could not check the browser push subscription: ${endpointError.message}`,
        errorCode: endpointError.code,
      }, { status: 500 });
    }
    endpointKnown = Boolean(matchingSubscription?.length);
  }

  let onboardingEligible = false;
  let pushEnabled = true;
  if (role === "accountant") {
    const { data: membership, error: membershipError } = await adminClient
      .from("workspace_members")
      .select("push_onboarding_seen_at, push_enabled")
      .eq("manager_id", managerId)
      .eq("user_id", user.id)
      .maybeSingle();
    if (membershipError) {
      console.error("Could not check the Accountant's first-time push prompt:", membershipError);
      return Response.json({
        error: `Could not check the notification prompt status: ${membershipError.message}`,
        errorCode: membershipError.code,
      }, { status: 500 });
    }
    onboardingEligible = membership?.push_onboarding_seen_at === null;
    pushEnabled = membership?.push_enabled !== false;
  } else {
    const { data: manager, error: managerError } = await adminClient
      .from("managers")
      .select("push_enabled")
      .eq("user_id", user.id)
      .maybeSingle();
    if (managerError) {
      console.error("Could not check the Manager's workspace push preference:", managerError);
      return Response.json({
        error: `Could not check the Push alerts preference: ${managerError.message}`,
        errorCode: managerError.code,
      }, { status: 500 });
    }
    pushEnabled = manager?.push_enabled !== false;
  }

  const endpointOrigins = Array.from(new Set((data ?? []).map((subscription) => {
    try {
      return new URL(subscription.endpoint).origin;
    } catch {
      return "invalid";
    }
  })));
  console.info("[Workspace Push] saved subscription status:", {
    workspaceRole: role,
    subscriptionCount: data?.length ?? 0,
    endpointOrigins,
    browserEndpointKnown: endpointKnown,
    pushEnabled,
    vapidConfigured: Boolean(publicKey),
  });

  return Response.json({
    pushAvailable: Boolean(publicKey),
    vapidPublicKey: publicKey,
    endpoints: (data ?? []).map((subscription) => subscription.endpoint),
    endpointKnown,
    pushEnabled,
    onboardingEligible,
  }, { headers: { "Cache-Control": "no-store" } });
}

export async function PATCH(request: Request) {
  const authResult = await getWorkspaceTeamContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, managerId, role, user } = authResult.context;
  if (role !== "accountant" && role !== "manager") {
    return Response.json({ error: "A workspace account is required to update this preference." }, { status: 403 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  if (!isRecord(payload)) {
    return Response.json({ error: "A valid prompt acknowledgement is required." }, { status: 400 });
  }

  if (typeof payload.pushEnabled === "boolean") {
    let savedPreference: boolean | null = null;
    let preferenceError: { code?: string; message: string } | null = null;
    if (role === "accountant") {
      const result = await adminClient
        .from("workspace_members")
        .update({ push_enabled: payload.pushEnabled })
        .eq("manager_id", managerId)
        .eq("user_id", user.id)
        .eq("role", "accountant")
        .select("push_enabled")
        .maybeSingle();
      savedPreference = result.data?.push_enabled ?? null;
      preferenceError = result.error;
    } else {
      const result = await adminClient
        .from("managers")
        .update({ push_enabled: payload.pushEnabled })
        .eq("user_id", user.id)
        .select("push_enabled")
        .maybeSingle();
      savedPreference = result.data?.push_enabled ?? null;
      preferenceError = result.error;
    }
    if (preferenceError || savedPreference !== payload.pushEnabled) {
      console.error("Could not save the workspace push preference:", preferenceError ?? {
        managerId,
        userId: user.id,
        role,
        reason: "Workspace account was not found.",
      });
      return Response.json({
        error: `Could not save the Push alerts preference: ${preferenceError?.message ?? "workspace account was not found"}`,
        ...(preferenceError?.code ? { errorCode: preferenceError.code } : {}),
      }, { status: 500 });
    }
    return Response.json({ pushEnabled: savedPreference });
  }

  if (role !== "accountant" || payload.markOnboardingSeen !== true) {
    return Response.json({ error: "A valid prompt acknowledgement is required." }, { status: 400 });
  }
  const { data, error } = await adminClient
    .from("workspace_members")
    .update({ push_onboarding_seen_at: new Date().toISOString() })
    .eq("manager_id", managerId)
    .eq("user_id", user.id)
    .is("push_onboarding_seen_at", null)
    .select("user_id")
    .maybeSingle();
  if (error) {
    console.error("Could not record the Accountant's first-time push prompt:", error);
    return Response.json({
      error: `Could not save the notification prompt status: ${error.message}`,
      errorCode: error.code,
    }, { status: 500 });
  }
  return Response.json({ seen: Boolean(data) });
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

  const { adminClient, managerId, role, user } = authResult.context;
  const { error } = await adminClient
    .from("workspace_push_subscriptions")
    .upsert({
      manager_id: managerId,
      user_id: user.id,
      role,
      ...subscription,
      updated_at: new Date().toISOString(),
    }, { onConflict: "endpoint,manager_id" });
  if (error) {
    console.error("Could not save a workspace push subscription:", {
      managerId,
      userId: user.id,
      endpointOrigin: new URL(subscription.endpoint).origin,
      code: error.code,
      message: error.message,
    });
    return Response.json({
      error: `Could not enable push notifications for this workspace: ${error.message}`,
      errorCode: error.code,
    }, { status: 500 });
  }

  if (role === "accountant") {
    const { error: preferenceError } = await adminClient
      .from("workspace_members")
      .update({ push_enabled: true })
      .eq("manager_id", managerId)
      .eq("user_id", user.id)
      .eq("role", "accountant");
    if (preferenceError) {
      console.error("Could not enable the Accountant's workspace push preference:", preferenceError);
      return Response.json({
        error: `Could not save the Push alerts preference: ${preferenceError.message}`,
        errorCode: preferenceError.code,
      }, { status: 500 });
    }
  } else {
    const { error: preferenceError } = await adminClient
      .from("managers")
      .update({ push_enabled: true })
      .eq("user_id", user.id);
    if (preferenceError) {
      console.error("Could not enable the Manager's workspace push preference:", preferenceError);
      return Response.json({
        error: `Could not save the Push alerts preference: ${preferenceError.message}`,
        errorCode: preferenceError.code,
      }, { status: 500 });
    }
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
  const endpoint = isRecord(payload) && typeof payload.endpoint === "string"
    ? payload.endpoint.trim()
    : "";
  if (endpoint && (endpoint.length > 2048 || !isAllowedPushEndpoint(endpoint))) {
    return Response.json({ error: "A valid browser push endpoint is required." }, { status: 400 });
  }

  const { adminClient, managerId, user, role } = authResult.context;
  if (role === "accountant") {
    const { data: membership, error: preferenceError } = await adminClient
      .from("workspace_members")
      .update({ push_enabled: false })
      .eq("manager_id", managerId)
      .eq("user_id", user.id)
      .eq("role", "accountant")
      .select("user_id")
      .maybeSingle();
    if (preferenceError || !membership) {
      console.error("Could not disable the Accountant's workspace push preference:", preferenceError ?? {
        managerId,
        userId: user.id,
        reason: "Workspace membership was not found.",
      });
      return Response.json({
        error: `Could not save the Push alerts preference: ${preferenceError?.message ?? "workspace membership was not found"}`,
        ...(preferenceError?.code ? { errorCode: preferenceError.code } : {}),
      }, { status: 500 });
    }
  } else {
    const { data: manager, error: preferenceError } = await adminClient
      .from("managers")
      .update({ push_enabled: false })
      .eq("user_id", user.id)
      .select("user_id")
      .maybeSingle();
    if (preferenceError || !manager) {
      console.error("Could not disable the Manager's workspace push preference:", preferenceError ?? {
        managerId,
        userId: user.id,
        reason: "Manager account was not found.",
      });
      return Response.json({
        error: `Could not save the Push alerts preference: ${preferenceError?.message ?? "Manager account was not found"}`,
        ...(preferenceError?.code ? { errorCode: preferenceError.code } : {}),
      }, { status: 500 });
    }
  }
  if (!endpoint) {
    return Response.json({
      enabled: false,
      pushEnabled: false,
      unsubscribeDevice: false,
    });
  }
  const { error } = await adminClient
    .from("workspace_push_subscriptions")
    .delete()
    .eq("manager_id", managerId)
    .eq("user_id", user.id)
    .eq("endpoint", endpoint);
  if (error) {
    console.error("Could not disable workspace push notifications:", error);
    return Response.json({
      error: `Could not disable push notifications for this workspace: ${error.message}`,
      errorCode: error.code,
    }, { status: 500 });
  }
  const { data: otherSubscriptions, error: otherSubscriptionsError } = await adminClient
    .from("workspace_push_subscriptions")
    .select("id")
    .eq("endpoint", endpoint)
    .limit(1);
  if (otherSubscriptionsError) {
    console.error("Could not check whether another workspace uses this browser push subscription:", otherSubscriptionsError);
  }
  return Response.json({
    enabled: false,
    pushEnabled: false,
    unsubscribeDevice: !otherSubscriptionsError && !(otherSubscriptions?.length),
  });
}
