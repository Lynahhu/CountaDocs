type WorkspacePushStatusResponse = {
  pushAvailable?: boolean;
  vapidPublicKey?: string | null;
  endpoints?: string[];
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
  onboardingEligible: boolean;
};

export function isBrowserPushSupported() {
  return "serviceWorker" in navigator
    && "PushManager" in window
    && "Notification" in window;
}

async function fetchWorkspacePushStatus(headers: Record<string, string>): Promise<WorkspacePushStatus> {
  const response = await fetch("/api/team/push-subscriptions", {
    cache: "no-store",
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json() as WorkspacePushStatusResponse;
  if (!response.ok) throw new Error(result.error || "Could not load push notification settings.");

  const registration = "serviceWorker" in navigator
    ? await withTimeout(navigator.serviceWorker.getRegistration("/"), 5_000)
    : undefined;
  const subscription = await withTimeout(
    registration?.pushManager.getSubscription() ?? Promise.resolve(null),
    5_000,
  );
  const endpoint = subscription?.endpoint ?? "";
  const permission = "Notification" in window ? Notification.permission : "unsupported";

  return {
    pushAvailable: Boolean(result.pushAvailable),
    vapidPublicKey: result.vapidPublicKey ?? "",
    endpoint,
    enabled: Boolean(permission === "granted" && endpoint && result.endpoints?.includes(endpoint)),
    permission,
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

  const serviceWorkerUrl = "/sw.js?v=2";
  const serviceWorkerResponse = await fetch(serviceWorkerUrl, { cache: "no-store" });
  if (!serviceWorkerResponse.ok) {
    throw new Error("The workspace notification service worker could not be loaded.");
  }
  const registration = await navigator.serviceWorker.register(serviceWorkerUrl, {
    scope: "/",
    updateViaCache: "none",
  });
  await registration.update();
  const activeRegistration = await navigator.serviceWorker.ready;
  if (activeRegistration.scope !== registration.scope) {
    throw new Error("The workspace notification service worker could not be activated.");
  }
  const subscription = await activeRegistration.pushManager.getSubscription()
    ?? await activeRegistration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: decodeVapidPublicKey(vapidPublicKey),
    });
  const response = await fetch("/api/team/push-subscriptions", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ subscription: subscription.toJSON() }),
  });
  const result = await response.json() as { enabled?: boolean; error?: string };
  if (!response.ok || !result.enabled) {
    throw new Error(result.error || "Could not enable push notifications.");
  }
  return subscription.endpoint;
}

export async function disableWorkspacePushNotifications(
  headers: Record<string, string>,
  endpoint: string,
): Promise<boolean> {
  let endpointToDelete = endpoint;
  let localUnsubscribed = true;

  try {
    const registration = "serviceWorker" in navigator
      ? await navigator.serviceWorker.getRegistration("/")
      : undefined;
    const subscription = await registration?.pushManager.getSubscription();
    if (subscription) {
      endpointToDelete = subscription.endpoint;
      localUnsubscribed = await subscription.unsubscribe();
    }
  } catch (unsubscribeError: unknown) {
    console.error("Could not unsubscribe this device from workspace push notifications:", unsubscribeError);
    localUnsubscribed = false;
  }

  const response = await fetch("/api/team/push-subscriptions", {
    method: "DELETE",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ endpoint: endpointToDelete }),
  });
  const result = await response.json() as { error?: string };
  if (!response.ok) {
    throw new Error(result.error || "Could not disable push notifications.");
  }
  return localUnsubscribed;
}
