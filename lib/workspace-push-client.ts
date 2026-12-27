type WorkspacePushStatusResponse = {
  pushAvailable?: boolean;
  vapidPublicKey?: string | null;
  endpoints?: string[];
  error?: string;
};

export type WorkspacePushStatus = {
  pushAvailable: boolean;
  vapidPublicKey: string;
  endpoint: string;
  enabled: boolean;
};

export function isBrowserPushSupported() {
  return "serviceWorker" in navigator
    && "PushManager" in window
    && "Notification" in window;
}

export async function loadWorkspacePushStatus(headers: Record<string, string>): Promise<WorkspacePushStatus> {
  const response = await fetch("/api/team/push-subscriptions", {
    cache: "no-store",
    headers,
  });
  const result = await response.json() as WorkspacePushStatusResponse;
  if (!response.ok) throw new Error(result.error || "Could not load push notification settings.");

  const registration = "serviceWorker" in navigator
    ? await navigator.serviceWorker.getRegistration()
    : undefined;
  const subscription = await registration?.pushManager.getSubscription();
  const endpoint = subscription?.endpoint ?? "";

  return {
    pushAvailable: Boolean(result.pushAvailable),
    vapidPublicKey: result.vapidPublicKey ?? "",
    endpoint,
    enabled: Boolean(endpoint && result.endpoints?.includes(endpoint)),
  };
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

  const registration = await navigator.serviceWorker.register("/sw.js");
  const subscription = await registration.pushManager.getSubscription()
    ?? await registration.pushManager.subscribe({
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
) {
  const response = await fetch("/api/team/push-subscriptions", {
    method: "DELETE",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ endpoint }),
  });
  const result = await response.json() as { error?: string };
  if (!response.ok) {
    throw new Error(result.error || "Could not disable push notifications.");
  }
}
