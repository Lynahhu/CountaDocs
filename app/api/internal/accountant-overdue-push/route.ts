import { timingSafeEqual } from "node:crypto";
import {
  createAdminClient,
  getServerConfig,
} from "@/lib/manager-auth-server";
import {
  createAndSendWorkspaceNotifications,
  sendWorkspaceNotificationPushes,
} from "@/lib/workspace-notification-delivery";
import type { WorkspaceNotification } from "@/lib/workspace-push";

type ClaimedOverdueNotification = WorkspaceNotification & {
  manager_id: string;
  accountant_request_id: string;
  attempt_count: number;
};

function isClaimedOverdueNotification(value: unknown): value is ClaimedOverdueNotification {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const notification = value as Record<string, unknown>;
  return typeof notification.id === "string"
    && typeof notification.manager_id === "string"
    && typeof notification.recipient_id === "string"
    && notification.type === "reminder"
    && typeof notification.title === "string"
    && notification.title.startsWith("Overdue: ")
    && typeof notification.message === "string"
    && typeof notification.accountant_request_id === "string"
    && (notification.target_url === null || typeof notification.target_url === "string")
    && typeof notification.attempt_count === "number"
    && Number.isInteger(notification.attempt_count)
    && notification.attempt_count > 0;
}

function matchesServiceRoleToken(actual: string | null, expected: string) {
  const actualBuffer = Buffer.from(actual ?? "");
  const expectedBuffer = Buffer.from(`Bearer ${expected}`);
  return actualBuffer.length === expectedBuffer.length
    && timingSafeEqual(actualBuffer, expectedBuffer);
}

function retryAt(attemptCount: number) {
  const exponent = Math.min(Math.max(attemptCount - 1, 0), 6);
  const delaySeconds = Math.min(60 * (2 ** exponent), 3600);
  return new Date(Date.now() + delaySeconds * 1000).toISOString();
}

export async function POST(request: Request) {
  const config = getServerConfig();
  if (!config) {
    return Response.json({ error: "Server-side Supabase access is not configured." }, { status: 503 });
  }
  if (!matchesServiceRoleToken(request.headers.get("authorization"), config.serviceRoleKey)) {
    return Response.json({ error: "Unauthorized." }, { status: 401 });
  }

  const adminClient = createAdminClient(config);
  const { data, error } = await adminClient.rpc("claim_accountant_overdue_workspace_push_notifications", {
    p_now: new Date().toISOString(),
    p_limit: 10,
  });
  if (error) {
    console.error("Could not claim overdue workspace push notifications:", error);
    return Response.json({ error: "Could not claim overdue workspace push notifications." }, { status: 500 });
  }
  if (!Array.isArray(data) || !data.every(isClaimedOverdueNotification)) {
    console.error("The overdue workspace push claim returned invalid notification data.");
    return Response.json({ error: "The overdue workspace push queue returned invalid data." }, { status: 500 });
  }

  let results: Array<"sent" | "skipped" | "pending">;
  try {
    results = await Promise.all(data.map(async (notification) => {
      let deliveryError: string | null = null;
      let deliveredCount = 0;
      let withoutSubscription = false;
      let pushDisabled = false;
      let withoutWorkspaceMembership = false;
      const { data: request, error: requestError } = await adminClient
        .from("accountant_document_requests")
        .select("id, status, required_document_count")
        .eq("id", notification.accountant_request_id)
        .eq("manager_id", notification.manager_id)
        .eq("accountant_id", notification.recipient_id)
        .maybeSingle();
      if (requestError) {
        console.error("Could not verify the Accountant request before overdue push delivery:", requestError);
        throw new Error("Could not verify the Accountant request before overdue push delivery.");
      }
      if (!request || request.status === "cancelled") {
        const { error } = await adminClient
          .from("workspace_notifications")
          .update({ web_push_status: "skipped", web_push_claimed_at: null, is_read: true })
          .eq("id", notification.id)
          .eq("web_push_status", "processing");
        if (error) throw error;
        return "skipped";
      }
      const { count: uploadedCount, error: uploadCountError } = await adminClient
        .from("accountant_private_documents")
        .select("id", { count: "exact", head: true })
        .eq("accountant_request_id", request.id)
        .eq("manager_id", notification.manager_id)
        .eq("accountant_id", notification.recipient_id);
      if (uploadCountError) {
        console.error("Could not verify the Accountant request's upload progress before overdue push:", uploadCountError);
        throw new Error("Could not verify the Accountant request's upload progress.");
      }
      if ((uploadedCount ?? 0) >= request.required_document_count) {
        const { error } = await adminClient
          .from("workspace_notifications")
          .update({ web_push_status: "skipped", web_push_claimed_at: null, is_read: true })
          .eq("id", notification.id)
          .eq("web_push_status", "processing");
        if (error) throw error;
        return "skipped";
      }
      try {
        const delivery = await sendWorkspaceNotificationPushes(
          adminClient,
          notification.manager_id,
          [notification],
        );
        deliveredCount = delivery.sent;
        withoutSubscription = delivery.recipientsWithoutSubscription > 0 && delivery.attempted === 0;
        pushDisabled = delivery.recipientsPushDisabled > 0 && delivery.attempted === 0;
        withoutWorkspaceMembership = delivery.recipientsWithoutWorkspaceMembership > 0
          && delivery.attempted === 0;
        console.info("Overdue Accountant Web Push delivery result:", {
          managerId: notification.manager_id,
          recipientId: notification.recipient_id,
          notificationId: notification.id,
          ...delivery,
        });
        if (delivery.sent === 0 && !withoutSubscription && !pushDisabled && !withoutWorkspaceMembership) {
          deliveryError = `Push delivery returned ${delivery.status} (attempted ${delivery.attempted}, failed ${delivery.failed}).`;
        } else if (delivery.failed > 0) {
          deliveryError = `${delivery.failed} device delivery attempt(s) failed after ${delivery.sent} were accepted.`;
        }
      } catch (pushError: unknown) {
        deliveryError = pushError instanceof Error ? pushError.message : "Push delivery failed.";
      }

      const status = deliveredCount > 0
        ? "sent"
        : withoutSubscription || pushDisabled || withoutWorkspaceMembership
          ? "skipped"
          : "pending";
      const { data: updated, error: updateError } = await adminClient
        .from("workspace_notifications")
        .update({
          web_push_status: status,
          web_push_claimed_at: null,
          web_push_next_attempt_at: status === "pending" ? retryAt(notification.attempt_count) : null,
          web_push_last_error: deliveryError,
        })
        .eq("id", notification.id)
        .eq("web_push_status", "processing")
        .select("id")
        .maybeSingle();
      if (updateError || !updated) {
        console.error("Could not update an overdue workspace push result:", updateError ?? notification.id);
        throw new Error("Could not update an overdue workspace push result.");
      }

      if (notification.attempt_count === 1) {
        const overdueMatch = notification.message.match(/^Documents are past due \((.+)\)\./);
        if (overdueMatch) {
          const requestName = notification.title.slice("Overdue: ".length).trim();
          const deadlineDate = overdueMatch[1].trim();
          const { data: accountantProfile } = await adminClient
            .from("profiles")
            .select("full_name, email")
            .eq("id", notification.recipient_id)
            .maybeSingle();
          const accountantName = accountantProfile?.full_name?.trim()
            || accountantProfile?.email?.split("@")[0]
            || "Accountant";
          try {
            const { notifications: managerOverdueNotifs, pushDelivery } = await createAndSendWorkspaceNotifications(
              adminClient,
              notification.manager_id,
              [{
                manager_id: notification.manager_id,
                recipient_id: notification.manager_id,
                sender_id: notification.recipient_id,
                accountant_request_id: notification.accountant_request_id,
                type: "reminder",
                title: `Overdue: ${requestName}`,
                message: `${accountantName} hasn't submitted the required documents (due ${deadlineDate}).`,
              }],
            );
            console.info("Manager overdue workspace notification delivery result:", {
              managerId: notification.manager_id,
              recipientId: notification.manager_id,
              notificationIds: managerOverdueNotifs.map((item) => item.id),
              ...pushDelivery,
            });
          } catch (managerOverdueError: unknown) {
            console.error("Could not create and deliver the Manager overdue workspace notification:", managerOverdueError);
          }
        }
      }

      return status;
    }));
  } catch (processingError: unknown) {
    console.error("Could not process claimed overdue workspace push notifications:", processingError);
    return Response.json({ error: "Could not process overdue workspace push notifications." }, { status: 500 });
  }

  return Response.json(
    {
      claimed: data.length,
      sent: results.filter((status) => status === "sent").length,
      skipped: results.filter((status) => status === "skipped").length,
      retrying: results.filter((status) => status === "pending").length,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
