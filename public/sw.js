self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      payload = { body: event.data.text() };
    }
  }

  const tag = payload.tag || "workspace-notification";

  event.waitUntil((async () => {
    if (payload.type === "message") {
      const target = new URL(payload.url || "/", self.location.origin);
      const targetsMessages = target.searchParams.get("view")?.toLowerCase() === "messages";
      const targetWorkspaceId = target.searchParams.get("workspaceId");
      const openClients = targetsMessages
        ? await self.clients.matchAll({ type: "window", includeUncontrolled: true })
        : [];
      const threadAlreadyOpen = targetsMessages && openClients.some((client) => {
        if (client.visibilityState !== "visible" || !client.focused) return false;
        try {
          const clientUrl = new URL(client.url);
          return clientUrl.origin === target.origin
            && clientUrl.pathname === target.pathname
            && clientUrl.searchParams.get("view")?.toLowerCase() === "messages"
            && (!targetWorkspaceId || clientUrl.searchParams.get("workspaceId") === targetWorkspaceId);
        } catch {
          return false;
        }
      });
      if (threadAlreadyOpen) return;
    }

    await self.registration.showNotification(payload.title || "CountaDocs", {
      body: payload.body || "You have a new workspace notification.",
      tag,
      renotify: false,
      silent: false,
      vibrate: [200, 100, 200],
      icon: "/icons/push-icon-192.png?v=2",
      badge: "/icons/push-icon-192.png?v=2",
      data: { url: payload.url || "/accountant" },
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "/accountant", self.location.origin);
  if (target.origin !== self.location.origin) return;

  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (clients) => {
    const targetWorkspaceId = target.searchParams.get("workspaceId");
    const matchingClient = clients.find((client) => {
      const clientUrl = new URL(client.url);
      return clientUrl.origin === target.origin
        && clientUrl.pathname === target.pathname
        && clientUrl.searchParams.get("workspaceId") === targetWorkspaceId;
    });
    if (matchingClient) {
      await matchingClient.navigate(target.href);
      return matchingClient.focus();
    }
    return self.clients.openWindow(target.href);
  }));
});
