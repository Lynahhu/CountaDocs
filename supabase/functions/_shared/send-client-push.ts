import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

const soundFiles: Record<string, string> = {
  bell: "bell.wav",
  soft_chime: "soft_chime.wav",
  double_bell: "double_bell.wav",
};

export type ExpoPushTicket = {
  id: string;
  tokenId: string;
};

export type ClientPushResult = {
  targetCount: number;
  recipientCount: number;
  acceptedCount: number;
  skipped: number;
  tickets: ExpoPushTicket[];
  failures: string[];
  retryable: boolean;
};

export async function sendClientPush(
  admin: SupabaseClient,
  clientId: string,
  title: string,
  body: string,
  notificationId: string,
  reminderId?: string,
  extraData?: Record<string, unknown>,
): Promise<ClientPushResult> {
  const result: ClientPushResult = {
    targetCount: 0,
    recipientCount: 0,
    acceptedCount: 0,
    skipped: 0,
    tickets: [],
    failures: [],
    retryable: false,
  };
  const { data: members, error: membersError } = await admin
    .from("client_members")
    .select("user_id")
    .eq("client_id", clientId);
  if (membersError) throw new Error(`Could not look up client app accounts: ${membersError.message}`);

  const memberIds = (members ?? []).map((member: { user_id: string }) => member.user_id);
  result.recipientCount = memberIds.length;
  if (memberIds.length === 0) {
    result.skipped = 1;
    result.failures.push("No verified client app account is linked to this email yet.");
    return result;
  }

  const [{ data: tokens, error: tokensError }, { data: preferences, error: preferencesError }] = await Promise.all([
    admin.from("client_push_tokens").select("id, user_id, expo_push_token").in("user_id", memberIds),
    admin.from("client_notification_preferences").select("user_id, sound_key").in("user_id", memberIds),
  ]);
  if (tokensError) throw new Error(`Could not look up client devices: ${tokensError.message}`);
  if (preferencesError) throw new Error(`Could not load client sound preferences: ${preferencesError.message}`);

  if (!tokens?.length) {
    result.skipped = memberIds.length;
    result.failures.push("No client phone has enabled push notifications yet.");
    return result;
  }

  result.targetCount = tokens.length;
  const soundByUser = new Map(
    (preferences ?? []).map((preference: { user_id: string; sound_key: string }) => [preference.user_id, preference.sound_key]),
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
      channelId: soundKey,
      priority: "high",
      data: { clientId, notificationId, ...(reminderId ? { reminderId } : {}), ...(extraData ?? {}) },
    };
  });

  for (let offset = 0; offset < messages.length; offset += 100) {
    const batch = messages.slice(offset, offset + 100);
    let response: Response;
    try {
      response = await fetch("https://exp.host/--/api/v2/push/send", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(batch.map((message) => ({
          to: message.to,
          title: message.title,
          body: message.body,
          sound: message.sound,
          channelId: message.channelId,
          priority: message.priority,
          data: message.data,
        }))),
      });
    } catch (error) {
      result.failures.push(error instanceof Error ? error.message : "Could not reach the Expo push service.");
      result.retryable = true;
      continue;
    }

    let payload: {
      data?: Array<{ status?: string; id?: string; message?: string; details?: { error?: string } }>;
      errors?: Array<{ message?: string }>;
    };
    try {
      payload = await response.json() as typeof payload;
    } catch {
      result.failures.push(`Expo returned an unreadable response (HTTP ${response.status}).`);
      result.retryable = response.status < 400 || response.status === 429 || response.status >= 500;
      continue;
    }

    if (!response.ok) {
      result.failures.push(payload.errors?.map((item) => item.message ?? "Expo rejected the push request.").join("; ")
        ?? `Expo push request failed with HTTP ${response.status}.`);
      if (response.status === 429 || response.status >= 500) result.retryable = true;
      continue;
    }

    const invalidTokenIds: string[] = [];
    for (const [index, ticket] of (payload.data ?? []).entries()) {
      const token = batch[index];
      if (ticket.status === "ok" && typeof ticket.id === "string" && token) {
        result.acceptedCount += 1;
        result.tickets.push({ id: ticket.id, tokenId: token.id });
      } else {
        result.failures.push(ticket.message ?? "Expo rejected a push notification.");
        if (ticket.details?.error === "DeviceNotRegistered" && token) {
          invalidTokenIds.push(token.id);
        }
      }
    }

    if ((payload.data?.length ?? 0) < batch.length) {
      result.failures.push("Expo returned an incomplete set of push tickets.");
      if (result.acceptedCount === 0) result.retryable = true;
    }
    if (invalidTokenIds.length > 0) {
      const { error } = await admin.from("client_push_tokens").delete().in("id", invalidTokenIds);
      if (error) result.failures.push(`Could not remove expired device registrations: ${error.message}`);
    }
  }

  return result;
}
