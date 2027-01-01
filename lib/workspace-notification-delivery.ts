import type { SupabaseClient } from "@supabase/supabase-js";
import { isMissingWorkspaceNotificationTargetUrl } from "@/lib/workspace-notification-schema";
import {
  sendWorkspacePushNotifications,
  type WorkspaceNotification,
  type WorkspacePushDeliverySummary,
} from "@/lib/workspace-push";

export type WorkspaceNotificationInsert = {
  manager_id: string;
  recipient_id: string;
  sender_id?: string | null;
  type: string;
  title: string;
  message: string;
  is_read?: boolean;
  related_message_id?: string | null;
  related_file_id?: string | null;
  accountant_request_id?: string | null;
  target_url?: string | null;
};

export async function sendWorkspaceNotificationPushes(
  adminClient: SupabaseClient,
  managerId: string,
  notifications: WorkspaceNotification[],
) {
  return sendWorkspacePushNotifications(adminClient, managerId, notifications);
}

export async function createAndSendWorkspaceNotifications(
  adminClient: SupabaseClient,
  managerId: string,
  rows: WorkspaceNotificationInsert[],
  preparePushNotifications?: (notifications: WorkspaceNotification[]) => WorkspaceNotification[],
): Promise<{ notifications: WorkspaceNotification[]; pushDelivery: WorkspacePushDeliverySummary }> {
  if (rows.length === 0) {
    return {
      notifications: [],
      pushDelivery: await sendWorkspacePushNotifications(adminClient, managerId, []),
    };
  }

  const fields = "id, recipient_id, sender_id, type, title, message, related_message_id, related_file_id, target_url, accountant_request_id";
  let { data, error } = await adminClient
    .from("workspace_notifications")
    .insert(rows)
    .select(fields);
  if (error && isMissingWorkspaceNotificationTargetUrl(error)) {
    const fallbackFields = "id, recipient_id, sender_id, type, title, message, related_message_id, related_file_id, accountant_request_id";
    const fallback = await adminClient
      .from("workspace_notifications")
      .insert(rows.map((row) => Object.fromEntries(
        Object.entries(row).filter(([key]) => key !== "target_url"),
      )))
      .select(fallbackFields);
    data = fallback.data?.map((notification) => ({ ...notification, target_url: null })) ?? null;
    error = fallback.error;
  }
  if (error) throw error;

  const notifications = (data ?? []) as WorkspaceNotification[];
  const pushNotifications = preparePushNotifications?.(notifications) ?? notifications;
  const pushDelivery = await sendWorkspaceNotificationPushes(adminClient, managerId, pushNotifications);
  return { notifications, pushDelivery };
}
