import type { SupabaseClient } from "@supabase/supabase-js";

const soundFiles: Record<string, string> = {
  bell: "bell.wav",
  soft_chime: "soft_chime.wav",
  double_bell: "double_bell.wav",
};

export type ClientPushDeliveryStatus = "sent" | "skipped" | "failed";

export type ClientPushDeliveryResult = {
  status: ClientPushDeliveryStatus;
  notificationId: string | null;
  targetCount: number;
  acceptedCount: number;
  failures: string[];
  retryable: boolean;
};

export function normalizeDeadlineTimeZone(timeZone: unknown): string {
  if (typeof timeZone !== "string") return "UTC";
  const trimmed = timeZone.trim();
  if (!trimmed) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return trimmed;
  } catch {
    return "UTC";
  }
}

export function formatDeadlineDateAndTime24(isoDeadline: string, timeZone?: string | null) {
  const date = new Date(isoDeadline);
  const resolvedTimeZone = normalizeDeadlineTimeZone(timeZone);
  const dateLabel = new Intl.DateTimeFormat("en-US", {
    timeZone: resolvedTimeZone,
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(date);
  const timeLabel = new Intl.DateTimeFormat("en-GB", {
    timeZone: resolvedTimeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);

  return {
    dateLabel,
    timeLabel,
    timeZone: resolvedTimeZone,
  };
}

export async function sendClientPushNotification(
  adminClient: SupabaseClient,
  params: {
    clientId: string;
    createdBy: string;
    title: string;
    body: string;
    data?: Record<string, unknown>;
  },
): Promise<ClientPushDeliveryResult> {
  const { clientId, createdBy, title, body, data } = params;

  const { data: notification, error: notificationError } = await adminClient
    .from("client_notifications")
    .insert({
      client_id: clientId,
      created_by: createdBy,
      title,
      body,
    })
    .select("id")
    .single();

  if (notificationError || !notification?.id) {
    return {
      status: "failed",
      notificationId: null,
      targetCount: 0,
      acceptedCount: 0,
      failures: [notificationError?.message ?? "Could not save the in-app deadline notification."],
      retryable: true,
    };
  }

  const notificationId = String(notification.id);

  const { data: members, error: membersError } = await adminClient
    .from("client_members")
    .select("user_id")
    .eq("client_id", clientId);

  if (membersError) {
    return {
      status: "failed",
      notificationId,
      targetCount: 0,
      acceptedCount: 0,
      failures: [`Could not look up client app accounts: ${membersError.message}`],
      retryable: true,
    };
  }

  const memberIds = (members ?? []).map((member: { user_id: string }) => member.user_id);
  if (memberIds.length === 0) {
    return {
      status: "skipped",
      notificationId,
      targetCount: 0,
      acceptedCount: 0,
      failures: ["No verified client app account is linked to this client yet."],
      retryable: false,
    };
  }

  const [
    { data: tokens, error: tokensError },
    { data: preferences, error: preferencesError },
  ] = await Promise.all([
    adminClient.from("client_push_tokens").select("id, user_id, expo_push_token").in("user_id", memberIds),
    adminClient.from("client_notification_preferences").select("user_id, sound_key").in("user_id", memberIds),
  ]);

  if (tokensError) {
    return {
      status: "failed",
      notificationId,
      targetCount: 0,
      acceptedCount: 0,
      failures: [`Could not look up client devices: ${tokensError.message}`],
      retryable: true,
    };
  }

  if (preferencesError) {
    return {
      status: "failed",
      notificationId,
      targetCount: 0,
      acceptedCount: 0,
      failures: [`Could not load client sound preferences: ${preferencesError.message}`],
      retryable: true,
    };
  }

  if (!tokens?.length) {
    return {
      status: "skipped",
      notificationId,
      targetCount: 0,
      acceptedCount: 0,
      failures: ["No client phone has enabled push notifications yet."],
      retryable: false,
    };
  }

  const soundByUser = new Map(
    (preferences ?? []).map((preference: { user_id: string; sound_key: string }) => [
      preference.user_id,
      preference.sound_key,
    ]),
  );

  const messages = tokens.map((token: { id: string; user_id: string; expo_push_token: string }) => {
    const soundKey = soundByUser.get(token.user_id) ?? "bell";
    const sound = soundFiles[String(soundKey)] ?? soundFiles.bell;
    return {
      id: token.id,
      to: token.expo_push_token,
      title,
      body,
      sound,
      channelId: String(soundKey),
      priority: "high",
      data: {
        clientId: String(clientId),
        notificationId,
        ...(data ?? {}),
      },
    };
  });

  let acceptedCount = 0;
  let retryable = false;
  const failures: string[] = [];

  for (let offset = 0; offset < messages.length; offset += 100) {
    const batch = messages.slice(offset, offset + 100);
    let response: Response;
    try {
      response = await fetch("https://exp.host/--/api/v2/push/send", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(
          batch.map((message) => ({
            to: message.to,
            title: message.title,
            body: message.body,
            sound: message.sound,
            channelId: message.channelId,
            priority: message.priority,
            data: message.data,
          })),
        ),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      failures.push(error instanceof Error ? error.message : "Could not reach the Expo push service.");
      retryable = true;
      continue;
    }

    let payload: {
      data?: Array<{ status?: string; id?: string; message?: string; details?: { error?: string } }>;
      errors?: Array<{ message?: string }>;
    };
    try {
      payload = await response.json() as typeof payload;
    } catch {
      failures.push(`Expo returned an unreadable response (HTTP ${response.status}).`);
      if (response.status < 400 || response.status === 429 || response.status >= 500) {
        retryable = true;
      }
      continue;
    }

    if (!response.ok) {
      failures.push(
        payload.errors?.map((item) => item.message ?? "Expo rejected the push request.").join("; ")
          || `Expo push request failed with HTTP ${response.status}.`,
      );
      if (response.status === 429 || response.status >= 500) {
        retryable = true;
      }
      continue;
    }

    const invalidTokenIds: string[] = [];
    for (const [index, ticket] of (payload.data ?? []).entries()) {
      const token = batch[index];
      if (ticket.status === "ok" && typeof ticket.id === "string" && token) {
        acceptedCount += 1;
      } else {
        failures.push(ticket.message ?? "Expo rejected a push notification.");
        if (ticket.details?.error === "DeviceNotRegistered" && token) {
          invalidTokenIds.push(token.id);
        }
      }
    }

    if ((payload.data?.length ?? 0) < batch.length) {
      failures.push("Expo returned an incomplete set of push tickets.");
      if (acceptedCount === 0) retryable = true;
    }

    if (invalidTokenIds.length > 0) {
      const { error: deleteError } = await adminClient
        .from("client_push_tokens")
        .delete()
        .in("id", invalidTokenIds);
      if (deleteError) {
        failures.push(`Could not remove expired device registrations: ${deleteError.message}`);
      }
    }
  }

  return {
    status: acceptedCount > 0 ? "sent" : "failed",
    notificationId,
    targetCount: tokens.length,
    acceptedCount,
    failures,
    retryable,
  };
}
