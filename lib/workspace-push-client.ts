type WorkspacePushStatusResponse = {
  pushAvailable?: boolean;
  vapidPublicKey?: string | null;
  endpoints?: string[];
  pushEnabled?: boolean;
  endpointKnown?: boolean;
  onboardingEligible?: boolean;
  error?: string;
};

function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timeoutId: number | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = window.setTimeout(
      () => reject(new DOMException("The browser push service did not respond in time.", "TimeoutError")),
      milliseconds,
    );
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timeoutId !== undefined) window.clearTimeout(timeoutId);
  });
}

export type WorkspacePushStatus = {
  pushAvailable: boolean;
  vapidPublicKey: string;
  endpoint: string;
  enabled: boolean;
  permission: NotificationPermission | "unsupported";
  pushEnabled: boolean;
  endpointKnown: boolean;
  onboardingEligible: boolean;
};

export function isBrowserPushSupported() {
  return "serviceWorker" in navigator
    && "PushManager" in window
    && "Notification" in window;
}

async function fetchWorkspacePushStatus(headers: Record<string, string>): Promise<WorkspacePushStatus> {
  const registration = "serviceWorker" in navigator
    ? await withTimeout(navigator.serviceWorker.getRegistration("/"), 5_000)
    : undefined;
  const subscription = await withTimeout(
    registration?.pushManager.getSubscription() ?? Promise.resolve(null),
    5_000,
  );
  const endpoint = subscription?.endpoint ?? "";
  const response = await fetch("/api/team/push-subscriptions", {
    cache: "no-store",
    headers: endpoint ? { ...headers, "x-push-endpoint": endpoint } : headers,
    signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json() as WorkspacePushStatusResponse;
  if (!response.ok) throw new Error(result.error || "Could not load push notification settings.");

  const permission = "Notification" in window ? Notification.permission : "unsupported";
  const pushEnabled = result.pushEnabled === true;
  const localSubscriptionActive = Boolean(
    subscription && registration?.active?.state === "activated",
  );
  const serverSubscriptionPresent = Boolean(endpoint && result.endpoints?.includes(endpoint));
  const endpointKnown = typeof result.endpointKnown === "boolean"
    ? result.endpointKnown
    : serverSubscriptionPresent;
  console.info("[Workspace Push] browser status", {
    origin: window.location.origin,
    pushAvailable: Boolean(result.pushAvailable),
    pushEnabled,
    permission,
    serviceWorkerRegistered: Boolean(registration),
    registrationScope: registration?.scope ?? null,
    activeWorkerState: registration?.active?.state ?? null,
    waitingWorkerState: registration?.waiting?.state ?? null,
    localSubscriptionPresent: Boolean(subscription),
    localSubscriptionActive,
    subscriptionEndpointOrigin: endpoint ? new URL(endpoint).origin : null,
    serverSubscriptionPresent,
    endpointKnown,
  });

  return {
    pushAvailable: Boolean(result.pushAvailable),
    vapidPublicKey: result.vapidPublicKey ?? "",
    endpoint,
    enabled: Boolean(pushEnabled && permission === "granted" && localSubscriptionActive && serverSubscriptionPresent),
    permission,
    pushEnabled,
    endpointKnown,
    onboardingEligible: Boolean(result.onboardingEligible),
  };
}

export function loadWorkspacePushStatus(headers: Record<string, string>): Promise<WorkspacePushStatus> {
  return withTimeout(fetchWorkspacePushStatus(headers), 15_000);
}

export async function markWorkspacePushOnboardingSeen(headers: Record<string, string>) {
  const response = await fetch("/api/team/push-subscriptions", {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ markOnboardingSeen: true }),
    signal: AbortSignal.timeout(10_000),
  });
  const result = await response.json() as { seen?: boolean; error?: string };
  if (!response.ok) throw new Error(result.error || "Could not save the notification prompt status.");
  return result.seen === true;
}

export async function setWorkspacePushPreference(
  headers: Record<string, string>,
  enabled: boolean,
) {
  const response = await fetch("/api/team/push-subscriptions", {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ pushEnabled: enabled }),
    signal: AbortSignal.timeout(10_000),
  });
  const result = await response.json() as { pushEnabled?: boolean; error?: string };
  if (!response.ok || result.pushEnabled !== enabled) {
    throw new Error(result.error || "Could not save the Push alerts preference.");
  }
  return result.pushEnabled;
}

function decodeVapidPublicKey(value: string) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const decoded = window.atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="));
  const bytes = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index += 1) {
    bytes[index] = decoded.charCodeAt(index);
  }
  return bytes.buffer;
}

export async function enableWorkspacePushNotifications(
  headers: Record<string, string>,
  vapidPublicKey: string,
  replaceExistingSubscription = false,
) {
  if (!vapidPublicKey) {
    throw new Error("Background push is not configured for this website yet.");
  }
  if (!isBrowserPushSupported()) {
    throw new Error("This browser does not support background push notifications.");
  }

  const permission = Notification.permission === "granted"
    ? "granted"
    : await Notification.requestPermission();
  if (permission !== "granted") {
    throw new Error("Allow notifications in your browser settings to enable push.");
  }

  const serviceWorkerUrl = "/sw.js";
  const serviceWorkerResponse = await fetch(serviceWorkerUrl, { cache: "no-store" });
  const workerContentType = serviceWorkerResponse.headers.get("content-type")?.toLowerCase() ?? "";
  const workerResponsePath = new URL(serviceWorkerResponse.url).pathname;
  if (
    !serviceWorkerResponse.ok
    || workerResponsePath !== serviceWorkerUrl
    || !/^(application|text)\/javascript\b/.test(workerContentType)
  ) {
    throw new Error("The workspace notification service worker could not be loaded.");
  }
  const existingRegistration = await withTimeout(
    navigator.serviceWorker.getRegistration("/"),
    5_000,
  );
  const registration = existingRegistration ?? await withTimeout(
    navigator.serviceWorker.register(serviceWorkerUrl, {
      scope: "/",
      updateViaCache: "none",
    }),
    15_000,
  );
  const activeRegistration = await withTimeout(navigator.serviceWorker.ready, 15_000);
  if (activeRegistration.scope !== registration.scope) {
    throw new Error("The workspace notification service worker could not be activated.");
  }
  let subscription = await withTimeout(activeRegistration.pushManager.getSubscription(), 10_000);
  if (subscription && replaceExistingSubscription) {
    const unsubscribed = await withTimeout(subscription.unsubscribe(), 10_000);
    if (!unsubscribed) {
      throw new Error("The stale browser push subscription could not be replaced.");
    }
    subscription = null;
  }
  if (!subscription) {
    subscription = await withTimeout(activeRegistration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: decodeVapidPublicKey(vapidPublicKey),
    }), 15_000);
  }
  const response = await fetch("/api/team/push-subscriptions", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ subscription: subscription.toJSON() }),
    signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json() as { enabled?: boolean; error?: string };
  if (!response.ok || !result.enabled) {
    console.error("[Workspace Push] subscription save failed", {
      origin: window.location.origin,
      httpStatus: response.status,
      error: result.error ?? null,
    });
    throw new Error(result.error || "Could not enable push notifications.");
  }
  console.info("[Workspace Push] subscription saved", {
    origin: window.location.origin,
    httpStatus: response.status,
    endpointOrigin: new URL(subscription.endpoint).origin,
  });
  return subscription.endpoint;
}

export async function disableWorkspacePushNotifications(
  headers: Record<string, string>,
  endpoint: string,
): Promise<boolean> {
  let endpointToDelete = endpoint;
  let subscription: PushSubscription | null = null;
  let localStateKnown = true;

  try {
    const registration = "serviceWorker" in navigator
      ? await navigator.serviceWorker.getRegistration("/")
      : undefined;
    subscription = await registration?.pushManager.getSubscription() ?? null;
    if (subscription) {
      endpointToDelete = subscription.endpoint;
    }
  } catch (unsubscribeError: unknown) {
    console.error("Could not inspect this device's workspace push subscription:", unsubscribeError);
    localStateKnown = false;
  }

  const response = await fetch("/api/team/push-subscriptions", {
    method: "DELETE",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ endpoint: endpointToDelete }),
    signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json() as { error?: string; unsubscribeDevice?: boolean };
  if (!response.ok) {
    throw new Error(result.error || "Could not disable push notifications.");
  }

  if (result.unsubscribeDevice === false) return true;
  if (!localStateKnown) return false;
  if (!subscription) return true;
  try {
    return await subscription.unsubscribe();
  } catch (unsubscribeError: unknown) {
    console.error("Could not unsubscribe this device from workspace push notifications:", unsubscribeError);
    return false;
  }
}
