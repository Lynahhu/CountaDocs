import { createECDH } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { sendNotification, setVapidDetails, WebPushError, type PushSubscription } from "web-push";

export type WorkspaceNotification = {
  id: string;
  recipient_id: string;
  sender_id?: string | null;
  title: string;
  message: string;
  type?: string;
  related_message_id?: string | null;
  related_file_id?: string | null;
  target_url?: string | null;
  pushTitle?: string;
  pushBody?: string;
};

type PushSubscriptionRow = {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
};

function getPushEndpointOrigin(endpoint: string) {
  try {
    return new URL(endpoint).origin;
  } catch {
    return null;
  }
}

export type WorkspacePushDeliverySummary = {
  status: "delivered" | "partial" | "not_configured" | "no_subscriptions" | "failed";
  attempted: number;
  sent: number;
  failed: number;
  recipientsWithoutSubscription: number;
};

function getVapidConfiguration() {
  const publicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY?.trim()
    || process.env.WEB_PUSH_VAPID_PUBLIC_KEY?.trim();
  const privateKey = process.env.VAPID_PRIVATE_KEY?.trim()
    || process.env.WEB_PUSH_VAPID_PRIVATE_KEY?.trim();
  const subject = process.env.WEB_PUSH_VAPID_SUBJECT?.trim();
  if (!publicKey || !privateKey || !subject) return null;

  try {
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(Buffer.from(privateKey, "base64url"));
    const derivedPublicKey = ecdh.getPublicKey(undefined, "uncompressed");
    if (!derivedPublicKey.equals(Buffer.from(publicKey, "base64url"))) {
      console.error("Web Push VAPID public and private keys do not match.");
      return null;
    }
  } catch (configurationError: unknown) {
    console.error("Web Push VAPID key configuration is invalid:", configurationError);
    return null;
  }

  return { publicKey, privateKey, subject };
}

function getWorkspacePushCopy(notification: WorkspaceNotification) {
  if (notification.pushTitle || notification.pushBody) {
    return {
      title: notification.pushTitle?.trim() || notification.title,
      body: notification.pushBody?.trim() || notification.message,
    };
  }

  if (notification.type === "reminder" && notification.title === "Overdue documents") {
    const match = notification.message.match(
      /^Your documents for (.+) were due on (.+?)\. Please upload the remaining \d+ document\(s\)\.$/,
    );
    if (match) {
      const deadlineDate = match[2].split(",")[0].replace(/\u00a0/g, " ").trim();
      return {
        title: `Overdue: ${match[1]}`,
        body: `Past deadline (${deadlineDate}) — action needed`,
      };
    }

    console.warn("Could not format an overdue workspace push payload; using its stored copy.", notification.id);
  }

  return { title: notification.title, body: notification.message };
}

export function getWebPushPublicKey() {
  const vapid = getVapidConfiguration();
  if (!vapid) return null;
  try {
    setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);
    return vapid.publicKey;
  } catch (configurationError: unknown) {
    console.error("Web Push VAPID configuration is invalid:", configurationError);
    return null;
  }
}

export async function sendWorkspacePushNotifications(
  adminClient: SupabaseClient,
  managerId: string,
  notifications: WorkspaceNotification[],
  targetEndpoint?: string,
): Promise<WorkspacePushDeliverySummary> {
  if (!notifications.length) {
    return {
      status: "no_subscriptions",
      attempted: 0,
      sent: 0,
      failed: 0,
      recipientsWithoutSubscription: 0,
    };
  }
  const vapid = getVapidConfiguration();
  if (!vapid) {
    console.warn("Web Push is not configured; workspace notifications remain available in-app.");
    return {
      status: "not_configured",
      attempted: 0,
      sent: 0,
      failed: 0,
      recipientsWithoutSubscription: 0,
    };
  }

  const managerSubmissionTitles = new Set(["Document submitted", "Document uploaded", "Request complete"]);
  const notificationsForRecipients = notifications.filter((notification) =>
    notification.recipient_id !== managerId
    || (
      notification.type === "file"
      && managerSubmissionTitles.has(notification.title)
      && typeof notification.sender_id === "string"
      && notification.sender_id !== managerId
    ),
  );
  const membershipCheckIds = Array.from(new Set(notificationsForRecipients.flatMap((notification) =>
    notification.recipient_id === managerId
      ? notification.sender_id ? [notification.sender_id] : []
      : [notification.recipient_id],
  )));
  if (!membershipCheckIds.length) {
    return {
      status: "no_subscriptions",
      attempted: 0,
      sent: 0,
      failed: 0,
      recipientsWithoutSubscription: 0,
    };
  }
  const { data: accountantMembers, error: membershipError } = await adminClient
    .from("workspace_members")
    .select("user_id")
    .eq("manager_id", managerId)
    .eq("role", "accountant")
    .in("user_id", membershipCheckIds);
  if (membershipError) {
    console.error("Could not verify workspace push recipients:", membershipError);
    return {
      status: "failed",
      attempted: 0,
      sent: 0,
      failed: membershipCheckIds.length,
      recipientsWithoutSubscription: 0,
    };
  }
  const accountantUserIds = new Set((accountantMembers ?? []).map((member) => member.user_id));
  const routedNotifications = notificationsForRecipients.filter((notification) =>
    notification.recipient_id === managerId
      ? typeof notification.sender_id === "string" && accountantUserIds.has(notification.sender_id)
      : accountantUserIds.has(notification.recipient_id),
  );
  const recipientIds = Array.from(new Set(routedNotifications.map((notification) => notification.recipient_id)));
  if (!recipientIds.length) {
    return {
      status: "no_subscriptions",
      attempted: 0,
      sent: 0,
      failed: 0,
      recipientsWithoutSubscription: 0,
    };
  }
  let subscriptionQuery = adminClient
    .from("workspace_push_subscriptions")
    .select("id, user_id, endpoint, p256dh, auth")
    .eq("manager_id", managerId)
    .in("user_id", recipientIds);
  if (targetEndpoint) {
    subscriptionQuery = subscriptionQuery.eq("endpoint", targetEndpoint);
  }
  const { data: subscriptions, error } = await subscriptionQuery;
  if (error) {
    console.error("Could not load workspace push subscriptions:", error);
    return {
      status: "failed",
      attempted: 0,
      sent: 0,
      failed: recipientIds.length,
      recipientsWithoutSubscription: 0,
    };
  }

  try {
    setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);
  } catch (configurationError: unknown) {
    console.error("Web Push VAPID configuration is invalid:", configurationError);
    return {
      status: "failed",
      attempted: 0,
      sent: 0,
      failed: recipientIds.length,
      recipientsWithoutSubscription: 0,
    };
  }
  const subscriptionsByUser = new Map<string, PushSubscriptionRow[]>();
  for (const subscription of (subscriptions ?? []) as PushSubscriptionRow[]) {
    const userSubscriptions = subscriptionsByUser.get(subscription.user_id) ?? [];
    userSubscriptions.push(subscription);
    subscriptionsByUser.set(subscription.user_id, userSubscriptions);
  }
  const recipientsWithoutSubscription = recipientIds.filter((recipientId) =>
    !subscriptionsByUser.has(recipientId),
  ).length;
  if (recipientsWithoutSubscription > 0) {
    console.warn("Workspace push recipients have no saved subscription:", {
      managerId,
      recipientIds: recipientIds.filter((recipientId) => !subscriptionsByUser.has(recipientId)),
      notificationIds: routedNotifications.map((notification) => notification.id),
    });
  }

  const deliveries = routedNotifications.flatMap((notification) =>
    (subscriptionsByUser.get(notification.recipient_id) ?? []).map(async (subscription) => {
      const browserSubscription: PushSubscription = {
        endpoint: subscription.endpoint,
        keys: { p256dh: subscription.p256dh, auth: subscription.auth },
      };
      const pushCopy = getWorkspacePushCopy(notification);
      const targetId = notification.related_message_id ?? notification.related_file_id;
      const targetParam = notification.related_message_id
        ? "messageId"
        : notification.related_file_id ? "fileId" : null;
      const url = new URLSearchParams({ workspaceId: managerId });
      if (targetId && targetParam) url.set(targetParam, targetId);
      if (notification.type === "nudge" || notification.type === "reminder") {
        url.set("view", "documents");
      }
      let targetUrl = `/accountant?${url.toString()}`;
      if (notification.target_url && notification.target_url.startsWith("/accountant?")) {
        try {
          const parsedTarget = new URL(notification.target_url, "https://workspace.invalid");
          if (
            parsedTarget.origin === "https://workspace.invalid"
            && parsedTarget.pathname === "/accountant"
            && parsedTarget.searchParams.get("workspaceId") === managerId
          ) {
            targetUrl = `${parsedTarget.pathname}${parsedTarget.search}${parsedTarget.hash}`;
          }
        } catch (targetError: unknown) {
          console.warn("Ignoring an invalid workspace notification destination:", targetError);
        }
      }
      const overdue = pushCopy.title.startsWith("Overdue:")
        || notification.title === "Overdue documents";
      const tagType = overdue
        ? "overdue"
        : notification.type === "reminder" || notification.type === "nudge"
          ? "reminder"
          : "workspace";
      const tag = `${tagType}-${notification.id}`;
      try {
        await sendNotification(browserSubscription, JSON.stringify({
          title: pushCopy.title,
          body: pushCopy.body,
          url: targetUrl,
          tag,
        }), { TTL: 60 * 60 * 24 * 28, urgency: "high", timeout: 10_000 });
        return true;
      } catch (pushError: unknown) {
        const statusCode = pushError instanceof WebPushError ? pushError.statusCode : null;
        const message = pushError instanceof Error ? pushError.message : String(pushError);
        if (pushError instanceof WebPushError && (pushError.statusCode === 404 || pushError.statusCode === 410)) {
          const { error: deleteError } = await adminClient
            .from("workspace_push_subscriptions")
            .delete()
            .eq("id", subscription.id);
          if (deleteError) console.error("Could not remove an expired workspace push subscription:", deleteError);
          console.error("Workspace Web Push provider rejected an expired subscription:", {
            managerId,
            recipientId: notification.recipient_id,
            notificationId: notification.id,
            endpointOrigin: getPushEndpointOrigin(subscription.endpoint),
            statusCode,
            message,
          });
          return false;
        }
        console.error("Workspace Web Push delivery failed:", {
          managerId,
          recipientId: notification.recipient_id,
          notificationId: notification.id,
          endpointOrigin: getPushEndpointOrigin(subscription.endpoint),
          statusCode,
          message,
        });
        return false;
      }
    }),
  );
  const results = await Promise.all(deliveries);
  const sent = results.filter(Boolean).length;
  const failed = results.length - sent;
  const status = results.length === 0
    ? "no_subscriptions"
    : failed === 0 && recipientsWithoutSubscription === 0
      ? "delivered"
      : sent > 0
        ? "partial"
        : "failed";

  return {
    status,
    attempted: results.length,
    sent,
    failed,
    recipientsWithoutSubscription,
  };
}
