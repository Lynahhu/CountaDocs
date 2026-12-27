export function isMissingWorkspaceNotificationTargetUrl(error: {
  code?: string;
  message?: string;
}) {
  return error.code === "42703" && error.message?.toLowerCase().includes("target_url") === true;
}
