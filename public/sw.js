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
      const targetView = target.searchParams.get("view")?.toLowerCase();
      const targetClientId = target.searchParams.get("clientId");
      const targetsMessages = targetView === "messages" || targetView === "manage-accountants";
      const targetWorkspaceId = target.searchParams.get("workspaceId");
      const openClients = targetsMessages
        ? await self.clients.matchAll({ type: "window", includeUncontrolled: true })
        : [];
      const focusedWorkspaceClient = targetsMessages && openClients.find((client) => {
        if (client.visibilityState !== "visible" || !client.focused) return false;
        try {
          const clientUrl = new URL(client.url);
          return clientUrl.origin === target.origin
            && clientUrl.pathname === target.pathname
            && (!targetWorkspaceId || clientUrl.searchParams.get("workspaceId") === targetWorkspaceId);
        } catch {
          return false;
        }
      });
      let focusedWorkspaceUrl;
      try {
        focusedWorkspaceUrl = focusedWorkspaceClient ? new URL(focusedWorkspaceClient.url) : null;
      } catch {
        focusedWorkspaceUrl = null;
      }
      const threadAlreadyOpen = focusedWorkspaceUrl
        && focusedWorkspaceUrl.searchParams.get("view")?.toLowerCase() === targetView
        && (!targetClientId || focusedWorkspaceUrl.searchParams.get("clientId") === targetClientId);
      if (threadAlreadyOpen) return;
      focusedWorkspaceClient?.postMessage({ type: "workspace-message-alert" });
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
