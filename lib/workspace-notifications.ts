type WorkspaceNotificationSignal = { title: string };

export function isOverdueWorkspaceNotification(notification: WorkspaceNotificationSignal) {
  return /^overdue(?:\s|:)/i.test(notification.title.trim());
}
