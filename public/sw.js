self.addEventListener("push", (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      payload = { body: event.data.text() };
    }
  }

  event.waitUntil(self.registration.showNotification(payload.title || "CountaDocs", {
    body: payload.body || "You have a new workspace notification.",
    tag: payload.tag || "countadocs-workspace",
    data: { url: payload.url || "/accountant" },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "/accountant", self.location.origin);
  if (target.origin !== self.location.origin) return;

  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (clients) => {
    const matchingClient = clients.find((client) => new URL(client.url).origin === self.location.origin);
    if (matchingClient) {
      await matchingClient.navigate(target.href);
      return matchingClient.focus();
    }
    return self.clients.openWindow(target.href);
  }));
});
