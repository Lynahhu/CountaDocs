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
  accountant_request_id?: string | null;
  target_url?: string | null;
  pushTitle?: string;
  pushBody?: string;
  persistDeliveryStatus?: boolean;
};

type PushSubscriptionRow = {
  id: string;
  user_id: string;
  role: "manager" | "accountant";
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
  recipientsPushDisabled: number;
  recipientsWithoutWorkspaceMembership: number;
  errors?: WorkspacePushFailure[];
};

export type WorkspacePushFailure = {
  phase: "configuration" | "recipient_lookup" | "subscription_lookup" | "send" | "subscription_cleanup" | "persist_status";
  recipientId: string | null;
  notificationId: string | null;
  endpointOrigin: string | null;
  statusCode: number | null;
  code?: string;
  message: string;
  responseBody?: string | null;
};

let lastVapidConfigurationSummary = "";

function getVapidConfiguration() {
  const publicKeySource = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY?.trim()
    ? "NEXT_PUBLIC_VAPID_PUBLIC_KEY"
    : process.env.WEB_PUSH_VAPID_PUBLIC_KEY?.trim()
      ? "WEB_PUSH_VAPID_PUBLIC_KEY"
      : null;
  const privateKeySource = process.env.VAPID_PRIVATE_KEY?.trim()
    ? "VAPID_PRIVATE_KEY"
    : process.env.WEB_PUSH_VAPID_PRIVATE_KEY?.trim()
      ? "WEB_PUSH_VAPID_PRIVATE_KEY"
      : null;
  const publicKey = publicKeySource
    ? process.env[publicKeySource]?.trim()
    : undefined;
  const privateKey = privateKeySource
    ? process.env[privateKeySource]?.trim()
    : undefined;
  const subject = process.env.WEB_PUSH_VAPID_SUBJECT?.trim();
  const summary = {
    configured: Boolean(publicKey && privateKey && subject),
    publicKeyDefined: Boolean(publicKey),
    publicKeySource,
    privateKeyDefined: Boolean(privateKey),
    privateKeySource,
    subjectDefined: Boolean(subject),
  };
  const summaryKey = JSON.stringify(summary);
  if (summaryKey !== lastVapidConfigurationSummary) {
    lastVapidConfigurationSummary = summaryKey;
    console.info("[Workspace Push] VAPID configuration status:", summary);
  }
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

function getMessageTargetUrl(notification: WorkspaceNotification, managerId: string) {
  if (!notification.target_url) return null;
  try {
    const target = new URL(notification.target_url, "https://workspace.invalid");
    if (target.origin !== "https://workspace.invalid") return null;
    const view = target.searchParams.get("view");
    if (isAccountantRecipient(notification, managerId)) {
      if (target.pathname !== "/accountant" || target.searchParams.get("workspaceId") !== managerId) return null;
    } else if (target.pathname !== "/" || (view !== "messages" && view !== "manage-accountants")) {
      return null;
    }
    const targetWorkspaceId = target.searchParams.get("workspaceId");
    if (targetWorkspaceId && targetWorkspaceId !== managerId) return null;
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return null;
  }
}

function isAccountantRecipient(notification: WorkspaceNotification, managerId: string) {
  return notification.recipient_id !== managerId;
}

function getWorkspacePushCopy(notification: WorkspaceNotification) {
  if (notification.pushTitle || notification.pushBody) {
    return {
      title: notification.pushTitle?.trim() || notification.title,
      body: notification.pushBody?.trim() || notification.message,
    };
  }

  if (notification.type === "message") {
    const messageMatch = notification.message.match(/^(.+?) sent a message: ([\s\S]*)$/);
    if (messageMatch) {
      return formatMessagePushCopy(messageMatch[1].trim(), messageMatch[2]);
    }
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

export function formatMessagePushCopy(
  senderName: string,
  messageText: string,
  requestName?: string | null,
) {
  const trimmedRequest = typeof requestName === "string" ? requestName.trim() : "";
  const title = trimmedRequest ? `${senderName} · ${trimmedRequest}` : senderName;
  const normalized = messageText.replace(/\s+/g, " ").trim();
  const body = !normalized
    ? "Sent an attachment"
    : normalized.length > 90
      ? `${normalized.slice(0, 87).trimEnd()}...`
      : normalized;
  return { title, body };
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
      recipientsPushDisabled: 0,
      recipientsWithoutWorkspaceMembership: 0,
    };
  }
  const failures: WorkspacePushFailure[] = [];
  const vapid = getVapidConfiguration();
  if (!vapid) {
    console.warn("Web Push is not configured; workspace notifications remain available in-app.");
    return {
      status: "not_configured",
      attempted: 0,
      sent: 0,
      failed: 0,
      recipientsWithoutSubscription: 0,
      recipientsPushDisabled: 0,
      recipientsWithoutWorkspaceMembership: 0,
    };
  }

  const managerSubmissionTitles = new Set(["Document submitted", "Document uploaded", "Request complete"]);
  const isManagerOverdueNotification = (notification: WorkspaceNotification) =>
    notification.recipient_id === managerId
    && notification.type === "reminder"
    && notification.title.startsWith("Overdue: ");
  const isAccountantTargetedNotification = (notification: WorkspaceNotification) =>
    notification.recipient_id !== managerId
    || (
      !isManagerOverdueNotification(notification)
      && (
        notification.type === "nudge"
        || notification.type === "reminder"
        || notification.type === "update"
      )
    );
  const notificationsForRecipients = notifications.filter((notification) =>
    isAccountantTargetedNotification(notification)
    || isManagerOverdueNotification(notification)
    || (
      (
        (notification.type === "file" && managerSubmissionTitles.has(notification.title))
        || (notification.type === "message" && notification.sender_id !== managerId)
      )
      && typeof notification.sender_id === "string"
    ),
  );
  const membershipCheckIds = Array.from(new Set(notificationsForRecipients.flatMap((notification) =>
    isAccountantTargetedNotification(notification)
      ? [notification.recipient_id]
      : notification.sender_id ? [notification.sender_id] : [],
  )));
  if (!membershipCheckIds.length) {
    console.warn("Workspace Web Push notifications have no routeable recipient user_id:", {
      managerId,
      notificationIds: notificationsForRecipients.map((notification) => notification.id),
      recipientIds: notificationsForRecipients.map((notification) => notification.recipient_id),
    });
    return {
      status: "no_subscriptions",
      attempted: 0,
      sent: 0,
      failed: 0,
      recipientsWithoutSubscription: 0,
      recipientsPushDisabled: 0,
      recipientsWithoutWorkspaceMembership: 0,
    };
  }
  const { data: accountantMembers, error: membershipError } = await adminClient
    .from("workspace_members")
    .select("user_id, push_enabled")
    .eq("manager_id", managerId)
    .eq("role", "accountant")
    .in("user_id", membershipCheckIds);
  if (membershipError) {
    console.error("Could not verify workspace push recipients:", membershipError);
    failures.push({
      phase: "recipient_lookup",
      recipientId: null,
      notificationId: null,
      endpointOrigin: null,
      statusCode: null,
      code: membershipError.code,
      message: membershipError.message,
    });
    return {
      status: "failed",
      attempted: 0,
      sent: 0,
      failed: membershipCheckIds.length,
      recipientsWithoutSubscription: 0,
      recipientsPushDisabled: 0,
      recipientsWithoutWorkspaceMembership: 0,
      errors: failures,
    };
  }
  const memberByUserId = new Map((accountantMembers ?? []).map((member) => [member.user_id, member]));
  const accountantUserIds = new Set(memberByUserId.keys());
  const missingMemberIds = membershipCheckIds.filter((userId) => !accountantUserIds.has(userId));
  if (missingMemberIds.length > 0) {
    console.warn("Workspace Web Push recipient user_id values do not match workspace_members:", {
      managerId,
      missingUserIds: missingMemberIds,
      notificationIds: notificationsForRecipients.map((notification) => notification.id),
    });
  }
  const notificationsForManager = notificationsForRecipients.filter((notification) =>
    !isAccountantTargetedNotification(notification),
  );
  let managerPushEnabled = notificationsForManager.length === 0;
  let managerPreferenceMissing = false;
  if (notificationsForManager.length > 0) {
    const { data: managerPreference, error: managerPreferenceError } = await adminClient
      .from("managers")
      .select("push_enabled")
      .eq("user_id", managerId)
      .maybeSingle();
    if (managerPreferenceError) {
      console.error("Could not verify the Manager's workspace push preference:", managerPreferenceError);
      failures.push({
        phase: "recipient_lookup",
        recipientId: managerId,
        notificationId: null,
        endpointOrigin: null,
        statusCode: null,
        code: managerPreferenceError.code,
        message: managerPreferenceError.message,
      });
      return {
        status: "failed",
        attempted: 0,
        sent: 0,
        failed: notificationsForManager.length,
        recipientsWithoutSubscription: 0,
        recipientsPushDisabled: 0,
        recipientsWithoutWorkspaceMembership: missingMemberIds.length,
        errors: failures,
      };
    }
    managerPreferenceMissing = !managerPreference;
    managerPushEnabled = managerPreference?.push_enabled !== false;
    if (managerPreferenceMissing) {
      console.warn("Workspace Web Push Manager recipient user_id was not found:", {
        managerId,
        notificationIds: notificationsForManager.map((notification) => notification.id),
      });
    }
  }
  const disabledRecipientIds = Array.from(new Set(notificationsForRecipients
    .filter((notification) =>
      isAccountantTargetedNotification(notification)
      && memberByUserId.has(notification.recipient_id)
      && memberByUserId.get(notification.recipient_id)?.push_enabled === false,
    )
    .map((notification) => notification.recipient_id)
    .concat(notificationsForManager.length > 0 && !managerPushEnabled && !managerPreferenceMissing ? [managerId] : [])));
  if (disabledRecipientIds.length > 0) {
    console.info("Workspace Web Push skipped by saved user preference:", {
      managerId,
      recipientIds: disabledRecipientIds,
    });
  }
  const routedNotifications = notificationsForRecipients.filter((notification) =>
    !isAccountantTargetedNotification(notification)
      ? managerPushEnabled
        && (
          isManagerOverdueNotification(notification)
          || (
            typeof notification.sender_id === "string"
            && accountantUserIds.has(notification.sender_id)
          )
        )
      : memberByUserId.get(notification.recipient_id)?.push_enabled !== false,
  );
  const recipientIds = Array.from(new Set(routedNotifications.map((notification) => notification.recipient_id)));
  if (!recipientIds.length) {
    return {
      status: "no_subscriptions",
      attempted: 0,
      sent: 0,
      failed: 0,
      recipientsWithoutSubscription: 0,
      recipientsPushDisabled: disabledRecipientIds.length,
      recipientsWithoutWorkspaceMembership: missingMemberIds.length + Number(managerPreferenceMissing),
    };
  }
  let subscriptionQuery = adminClient
    .from("workspace_push_subscriptions")
    .select("id, user_id, role, endpoint, p256dh, auth")
    .eq("manager_id", managerId)
    .in("user_id", recipientIds);
  if (targetEndpoint) {
    subscriptionQuery = subscriptionQuery.eq("endpoint", targetEndpoint);
  }
  const { data: subscriptions, error } = await subscriptionQuery;
  if (error) {
    console.error("Could not load workspace push subscriptions:", error);
    failures.push({
      phase: "subscription_lookup",
      recipientId: null,
      notificationId: null,
      endpointOrigin: null,
      statusCode: null,
      code: error.code,
      message: error.message,
    });
    return {
      status: "failed",
      attempted: 0,
      sent: 0,
      failed: recipientIds.length,
      recipientsWithoutSubscription: 0,
      recipientsPushDisabled: disabledRecipientIds.length,
      recipientsWithoutWorkspaceMembership: missingMemberIds.length + Number(managerPreferenceMissing),
      errors: failures,
    };
  }

  try {
    setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);
  } catch (configurationError: unknown) {
    console.error("Web Push VAPID configuration is invalid:", configurationError);
    failures.push({
      phase: "configuration",
      recipientId: null,
      notificationId: null,
      endpointOrigin: null,
      statusCode: null,
      message: configurationError instanceof Error ? configurationError.message : String(configurationError),
    });
    return {
      status: "failed",
      attempted: 0,
      sent: 0,
      failed: recipientIds.length,
      recipientsWithoutSubscription: 0,
      recipientsPushDisabled: disabledRecipientIds.length,
      recipientsWithoutWorkspaceMembership: missingMemberIds.length + Number(managerPreferenceMissing),
      errors: failures,
    };
  }
  const subscriptionsByUser = new Map<string, PushSubscriptionRow[]>();
  for (const subscription of (subscriptions ?? []) as PushSubscriptionRow[]) {
    const expectedRole = subscription.user_id === managerId ? "manager" : "accountant";
    if (subscription.role !== expectedRole) {
      console.error("Workspace push subscription role does not match its recipient:", {
        managerId,
        recipientId: subscription.user_id,
        expectedRole,
        storedRole: subscription.role,
      });
      continue;
    }
    const userSubscriptions = subscriptionsByUser.get(subscription.user_id) ?? [];
    userSubscriptions.push(subscription);
    subscriptionsByUser.set(subscription.user_id, userSubscriptions);
  }
  console.log("[PUSH DEBUG] subscriptions lookup", {
    managerId,
    recipientIds,
    totalSubscriptionsFound: (subscriptions ?? []).length,
    subscriptionsPerUser: recipientIds.map((id) => ({
      userId: id,
      count: (subscriptionsByUser.get(id) ?? []).length,
    })),
  });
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
      } else if (notification.type === "message") {
        url.set("view", "messages");
      }
      let targetUrl = !isAccountantTargetedNotification(notification)
        ? notification.type === "file" || isManagerOverdueNotification(notification)
          ? "/?view=documents"
          : "/?view=manage-accountants"
        : `/accountant?${url.toString()}`;
      if (notification.type === "message" && notification.target_url) {
        targetUrl = getMessageTargetUrl(notification, managerId) ?? targetUrl;
      } else if (isAccountantTargetedNotification(notification) && notification.target_url && notification.target_url.startsWith("/accountant?")) {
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
        const pushResult = await sendNotification(browserSubscription, JSON.stringify({
          title: pushCopy.title,
          body: pushCopy.body,
          url: targetUrl,
          tag,
          type: notification.type ?? "workspace",
        }), { TTL: 60 * 60 * 24 * 28, urgency: "high", timeout: 10_000 });
        console.log("[PUSH DEBUG] sendNotification OK", {
          managerId,
          recipientId: notification.recipient_id,
          notificationId: notification.id,
          endpointOrigin: getPushEndpointOrigin(subscription.endpoint),
          statusCode: pushResult.statusCode,
        });
        console.info("Workspace Web Push provider accepted notification:", {
          managerId,
          recipientId: notification.recipient_id,
          notificationId: notification.id,
          endpointOrigin: getPushEndpointOrigin(subscription.endpoint),
          statusCode: pushResult.statusCode,
        });
        return { notificationId: notification.id, sent: true };
      } catch (pushError: unknown) {
        const statusCode = pushError instanceof WebPushError ? pushError.statusCode : null;
        const message = pushError instanceof Error ? pushError.message : String(pushError);
        const responseBody = pushError instanceof WebPushError
          ? String(pushError.body).slice(0, 500)
          : null;
        failures.push({
          phase: "send",
          recipientId: notification.recipient_id,
          notificationId: notification.id,
          endpointOrigin: getPushEndpointOrigin(subscription.endpoint),
          statusCode,
          message,
          responseBody,
        });
        if (pushError instanceof WebPushError && (pushError.statusCode === 404 || pushError.statusCode === 410)) {
          const { error: deleteError } = await adminClient
            .from("workspace_push_subscriptions")
            .delete()
            .eq("endpoint", subscription.endpoint);
          if (deleteError) {
            console.error("Could not remove an expired workspace push subscription:", deleteError);
            failures.push({
              phase: "subscription_cleanup",
              recipientId: notification.recipient_id,
              notificationId: notification.id,
              endpointOrigin: getPushEndpointOrigin(subscription.endpoint),
              statusCode: null,
              code: deleteError.code,
              message: deleteError.message,
            });
          }
          console.error("Workspace Web Push provider rejected an expired subscription:", {
            managerId,
            recipientId: notification.recipient_id,
            notificationId: notification.id,
            endpointOrigin: getPushEndpointOrigin(subscription.endpoint),
            statusCode,
            message,
            responseBody,
          });
          return { notificationId: notification.id, sent: false };
        }
        console.log("[PUSH DEBUG] sendNotification ERROR", {
          managerId,
          recipientId: notification.recipient_id,
          notificationId: notification.id,
          endpointOrigin: getPushEndpointOrigin(subscription.endpoint),
          statusCode,
          message,
          responseBody,
        });
        console.error("Workspace Web Push delivery failed:", {
          managerId,
          recipientId: notification.recipient_id,
          notificationId: notification.id,
          endpointOrigin: getPushEndpointOrigin(subscription.endpoint),
          statusCode,
          message,
          responseBody,
        });
        return { notificationId: notification.id, sent: false };
      }
    }),
  );
  const deliveryResults = await Promise.all(deliveries);
  const sent = deliveryResults.filter((result) => result.sent).length;
  const failed = deliveryResults.length - sent;
  const notificationsAccepted = new Set(
    deliveryResults
      .filter((result) => result.sent)
      .map((result) => result.notificationId)
      .filter((notificationId) => routedNotifications.some((notification) =>
        notification.id === notificationId && notification.persistDeliveryStatus !== false
      )),
  );
  for (const notificationId of notificationsAccepted) {
    const { data: updated, error: updateError } = await adminClient
      .from("workspace_notifications")
      .update({
        web_push_status: "sent",
        web_push_claimed_at: null,
        web_push_next_attempt_at: null,
        web_push_last_error: null,
      })
      .eq("id", notificationId)
      .eq("manager_id", managerId)
      .or("web_push_status.is.null,web_push_status.eq.processing")
      .select("id")
      .maybeSingle();
    if (updateError || !updated) {
      const message = updateError?.message ?? "The notification's delivery status was not updated.";
      console.error("Could not save the accepted workspace push delivery status:", updateError ?? notificationId);
      failures.push({
        phase: "persist_status",
        recipientId: null,
        notificationId,
        endpointOrigin: null,
        statusCode: null,
        ...(updateError?.code ? { code: updateError.code } : {}),
        message,
      });
    }
  }
  const results = deliveryResults.map((result) => result.sent);
  const status = results.length === 0
    ? "no_subscriptions"
    : failed === 0
      && recipientsWithoutSubscription === 0
      && disabledRecipientIds.length === 0
      && missingMemberIds.length === 0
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
    recipientsPushDisabled: disabledRecipientIds.length,
    recipientsWithoutWorkspaceMembership: missingMemberIds.length + Number(managerPreferenceMissing),
    errors: failures,
  };
}
