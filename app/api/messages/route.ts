import { after } from "next/server";
import { getRequestAuthContext } from "@/lib/manager-auth-server";
import { resolveConnectedAccountantForWorkspace } from "@/lib/client-accountant-sync";
import { formatMessagePushCopy } from "@/lib/workspace-push";
import { sendWorkspaceNotificationPushes } from "@/lib/workspace-notification-delivery";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";

const clientIdPattern = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+)$/i;
const messageIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type MessageError = {
  message: string;
  code?: string;
  details?: string;
  hint?: string;
};

const interactiveMessageColumns = "id, conversation_id, client_id, sender_id, sender_role, body, created_at, manager_read_at, client_read_at, reply_to_message_id, forwarded_from_message_id, pinned_at";
const baseMessageColumns = "id, conversation_id, client_id, sender_id, sender_role, body, created_at, manager_read_at, client_read_at";
const systemEventColumns = "id, conversation_id, client_id, message_id, event_type, actor_id, actor_role, actor_name, created_at";
const messageDatabaseTimeoutMs = 15_000;

function errorResponse(message: string, status: number, error?: MessageError) {
  return Response.json(
    { data: null, error: error ?? { message } },
    { status },
  );
}

function isMissingInteractiveMessageColumns(error: { message: string }) {
  return /reply_to_message_id|forwarded_from_message_id|pinned_at/i.test(error.message)
    && /column|schema cache|does not exist|not found/i.test(error.message);
}

function isMissingSystemEventSchema(error: { code?: string; message: string }) {
  return error.code === "42P01"
    || error.code === "PGRST202"
    || error.code === "PGRST205"
    || /conversation_system_events|set_client_message_pinned_with_event/i.test(error.message)
      && /schema cache|does not exist|not found|could not find/i.test(error.message);
}

export async function GET(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, user, role } = authResult.context;
  if (role !== "manager" && role !== "platform_admin") {
    return errorResponse("An authorized workspace account is required.", 403);
  }

  const { data: conversations, error: conversationError } = await adminClient
    .from("conversations")
    .select("id")
    .eq("manager_id", user.id)
    .abortSignal(AbortSignal.timeout(messageDatabaseTimeoutMs));
  if (conversationError) {
    return errorResponse("Could not load workspace conversations.", 500, {
      message: conversationError.message,
      ...(conversationError.code ? { code: conversationError.code } : {}),
    });
  }

  const conversationIds = (conversations ?? []).map((conversation) => conversation.id);
  if (conversationIds.length === 0) {
    return Response.json(
      { data: [], events: [], error: null, interactiveActionsAvailable: true, systemEventsAvailable: true },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  const [initialMessages, systemEventResult] = await Promise.all([
    adminClient
      .from("client_messages")
      .select(interactiveMessageColumns)
      .in("conversation_id", conversationIds)
      .order("created_at", { ascending: true })
      .abortSignal(AbortSignal.timeout(messageDatabaseTimeoutMs)),
    adminClient
      .from("conversation_system_events")
      .select(systemEventColumns)
      .in("conversation_id", conversationIds)
      .eq("event_type", "message_pinned")
      .order("created_at", { ascending: true })
      .abortSignal(AbortSignal.timeout(messageDatabaseTimeoutMs)),
  ]);
  const { data: eventRows, error: eventError } = systemEventResult;
  let messageRows: unknown[] | null = initialMessages.data;
  let messageError = initialMessages.error;
  let interactiveActionsAvailable = true;

  if (messageError && isMissingInteractiveMessageColumns(messageError)) {
    const fallback = await adminClient
      .from("client_messages")
      .select(baseMessageColumns)
      .in("conversation_id", conversationIds)
      .order("created_at", { ascending: true })
      .abortSignal(AbortSignal.timeout(messageDatabaseTimeoutMs));
    messageRows = fallback.data;
    messageError = fallback.error;
    interactiveActionsAvailable = false;
  }

  if (messageError) {
    return errorResponse("Could not load workspace messages.", 500, {
      message: messageError.message,
      ...(messageError.code ? { code: messageError.code } : {}),
    });
  }

  const systemEventsAvailable = !eventError || !isMissingSystemEventSchema(eventError);
  if (eventError && systemEventsAvailable) {
    return errorResponse("Could not load conversation system events.", 500, {
      message: eventError.message,
      ...(eventError.code ? { code: eventError.code } : {}),
    });
  }

  return Response.json(
    {
      data: messageRows ?? [],
      events: eventRows ?? [],
      error: null,
      interactiveActionsAvailable,
      systemEventsAvailable,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function DELETE(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, user, role } = authResult.context;
  if (role !== "manager" && role !== "platform_admin") {
    return errorResponse("An authorized workspace account is required.", 403);
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return errorResponse("Request body must be valid JSON.", 400);
  }

  const messageId = payload && typeof payload === "object" && "message_id" in payload
    ? payload.message_id
    : null;
  if (typeof messageId !== "string" || !messageIdPattern.test(messageId)) {
    return errorResponse("A valid message_id is required.", 400);
  }

  const { data: message, error: messageError } = await adminClient
    .from("client_messages")
    .select("id, conversation_id, sender_id, sender_type")
    .eq("id", messageId)
    .abortSignal(AbortSignal.timeout(messageDatabaseTimeoutMs))
    .maybeSingle();
  if (messageError) {
    return errorResponse("Could not verify message ownership.", 500, {
      message: messageError.message,
      ...(messageError.code ? { code: messageError.code } : {}),
    });
  }
  if (!message || message.sender_id !== user.id || message.sender_type !== "manager") {
    return errorResponse("You can only delete your own manager messages.", 404);
  }

  const { data: conversation, error: conversationError } = await adminClient
    .from("conversations")
    .select("id")
    .eq("id", message.conversation_id)
    .eq("manager_id", user.id)
    .abortSignal(AbortSignal.timeout(messageDatabaseTimeoutMs))
    .maybeSingle();
  if (conversationError) {
    return errorResponse("Could not verify conversation ownership.", 500, {
      message: conversationError.message,
      ...(conversationError.code ? { code: conversationError.code } : {}),
    });
  }
  if (!conversation) return errorResponse("That conversation does not belong to your workspace.", 404);

  const { data: deletedMessage, error: deleteError } = await adminClient
    .from("client_messages")
    .delete()
    .eq("id", message.id)
    .eq("conversation_id", conversation.id)
    .eq("sender_id", user.id)
    .eq("sender_type", "manager")
    .select("id")
    .abortSignal(AbortSignal.timeout(messageDatabaseTimeoutMs))
    .maybeSingle();
  if (deleteError) {
    return errorResponse("Could not delete the message.", 500, {
      message: deleteError.message,
      ...(deleteError.code ? { code: deleteError.code } : {}),
    });
  }
  if (!deletedMessage) return errorResponse("The message was already removed or is no longer available.", 409);

  return Response.json({ data: deletedMessage, error: null });
}

export async function PATCH(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, user, role } = authResult.context;
  if (role !== "manager" && role !== "platform_admin") {
    return errorResponse("An authorized workspace account is required.", 403);
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return errorResponse("Request body must be valid JSON.", 400);
  }

  const requestData = payload && typeof payload === "object"
    ? payload as Record<string, unknown>
    : null;
  const messageId = requestData?.message_id;
  const pinned = requestData?.pinned;
  const replaceOldest = requestData?.replace_oldest;
  if (
    typeof messageId !== "string"
    || !messageIdPattern.test(messageId)
    || typeof pinned !== "boolean"
    || (replaceOldest !== undefined && typeof replaceOldest !== "boolean")
    || (replaceOldest === true && !pinned)
  ) {
    return errorResponse("A valid message_id and pinned value are required.", 400);
  }

  const { data: message, error: messageError } = await adminClient
    .from("client_messages")
    .select("id, conversation_id")
    .eq("id", messageId)
    .abortSignal(AbortSignal.timeout(messageDatabaseTimeoutMs))
    .maybeSingle();
  if (messageError) {
    return errorResponse("Could not verify message ownership.", 500, {
      message: messageError.message,
      ...(messageError.code ? { code: messageError.code } : {}),
    });
  }
  if (!message) return errorResponse("That message is not available.", 404);

  const { data: conversation, error: conversationError } = await adminClient
    .from("conversations")
    .select("id")
    .eq("id", message.conversation_id)
    .eq("manager_id", user.id)
    .abortSignal(AbortSignal.timeout(messageDatabaseTimeoutMs))
    .maybeSingle();
  if (conversationError) {
    return errorResponse("Could not verify conversation ownership.", 500, {
      message: conversationError.message,
      ...(conversationError.code ? { code: conversationError.code } : {}),
    });
  }
  if (!conversation) return errorResponse("That conversation does not belong to your workspace.", 404);

  const metadata = user.user_metadata;
  const actorName = [
    metadata.full_name,
    metadata.name,
    metadata.display_name,
    user.email?.split("@")[0],
  ].find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim()
    ?? "A participant";
  const { data: pinRows, error: pinError } = await adminClient
    .rpc("set_client_message_pinned_with_event", {
      p_conversation_id: conversation.id,
      p_message_id: message.id,
      p_pinned: pinned,
      p_replace_oldest: replaceOldest === true,
      p_actor_id: user.id,
      p_actor_name: actorName,
    })
    .abortSignal(AbortSignal.timeout(messageDatabaseTimeoutMs));
  if (pinError) {
    if (pinError.code === "23514") {
      return errorResponse("PIN_LIMIT_REACHED", 409, { message: pinError.message, code: "PIN_LIMIT_REACHED" });
    }
    if (pinError.code === "P0002") {
      return errorResponse("That message is not available in this conversation.", 404);
    }
    if (isMissingSystemEventSchema(pinError)) {
      const { data: currentMsg, error: msgFetchError } = await adminClient
        .from("client_messages")
        .select("id, pinned_at")
        .eq("id", message.id)
        .eq("conversation_id", conversation.id)
        .abortSignal(AbortSignal.timeout(messageDatabaseTimeoutMs))
        .maybeSingle();
      if (msgFetchError) {
        return errorResponse("Could not load the message pin state.", 500, {
          message: msgFetchError.message,
          ...(msgFetchError.code ? { code: msgFetchError.code } : {}),
        });
      }
      if (!currentMsg) {
        return errorResponse("That message is not available in this conversation.", 404);
      }

      if (!pinned) {
        const { data: unpinnedRow, error: unpinErr } = await adminClient
          .from("client_messages")
          .update({ pinned_at: null })
          .eq("id", message.id)
          .eq("conversation_id", conversation.id)
          .select("id, pinned_at")
          .maybeSingle();
        if (unpinErr) {
          return errorResponse("Could not unpin the message.", 500, {
            message: unpinErr.message,
            ...(unpinErr.code ? { code: unpinErr.code } : {}),
          });
        }
        return Response.json({
          data: { id: message.id, pinned_at: unpinnedRow?.pinned_at ?? null },
          replaced_message_id: null,
          system_event: null,
          error: null,
        });
      }

      if (currentMsg.pinned_at) {
        return Response.json({
          data: { id: message.id, pinned_at: currentMsg.pinned_at },
          replaced_message_id: null,
          system_event: null,
          error: null,
        });
      }

      const { data: existingPins, error: countErr } = await adminClient
        .from("client_messages")
        .select("id, pinned_at")
        .eq("conversation_id", conversation.id)
        .not("pinned_at", "is", null)
        .order("pinned_at", { ascending: true })
        .limit(4);
      if (countErr) {
        return errorResponse("Could not verify pinned messages count.", 500, {
          message: countErr.message,
          ...(countErr.code ? { code: countErr.code } : {}),
        });
      }

      let replacedMessageId: string | null = null;
      if ((existingPins?.length ?? 0) >= 3) {
        if (!replaceOldest) {
          return errorResponse("PIN_LIMIT_REACHED", 409, {
            message: "A conversation can have at most 3 pinned messages.",
            code: "PIN_LIMIT_REACHED",
          });
        }
        const oldest = existingPins![0];
        if (oldest) {
          const { error: clearErr } = await adminClient
            .from("client_messages")
            .update({ pinned_at: null })
            .eq("id", oldest.id)
            .eq("conversation_id", conversation.id);
          if (clearErr) {
            return errorResponse("Could not replace the oldest pinned message.", 500, {
              message: clearErr.message,
              ...(clearErr.code ? { code: clearErr.code } : {}),
            });
          }
          replacedMessageId = oldest.id;
        }
      }

      const pinnedAt = new Date().toISOString();
      const { data: pinnedRow, error: setPinErr } = await adminClient
        .from("client_messages")
        .update({ pinned_at: pinnedAt })
        .eq("id", message.id)
        .eq("conversation_id", conversation.id)
        .select("id, pinned_at")
        .maybeSingle();
      if (setPinErr) {
        return errorResponse("Could not pin this message.", 500, {
          message: setPinErr.message,
          ...(setPinErr.code ? { code: setPinErr.code } : {}),
        });
      }
      return Response.json({
        data: { id: message.id, pinned_at: pinnedRow?.pinned_at ?? pinnedAt },
        replaced_message_id: replacedMessageId,
        system_event: null,
        error: null,
      });
    }
    return errorResponse("Could not update the message pin and conversation event.", 500, {
      message: pinError.message,
      ...(pinError.code ? { code: pinError.code } : {}),
    });
  }

  const pinRow = Array.isArray(pinRows) ? pinRows[0] : null;
  const pinRecord = pinRow && typeof pinRow === "object"
    ? pinRow as Record<string, unknown>
    : null;
  if (
    !pinRecord
    || pinRecord.message_id !== message.id
    || (typeof pinRecord.pinned_at !== "string" && pinRecord.pinned_at !== null)
  ) {
    return errorResponse("The database did not confirm the message pin update.", 500);
  }

  return Response.json({
    data: { id: message.id, pinned_at: pinRecord.pinned_at },
    replaced_message_id: typeof pinRecord.replaced_message_id === "string"
      ? pinRecord.replaced_message_id
      : null,
    system_event: pinRecord.system_event ?? null,
    error: null,
  });
}

export async function POST(request: Request) {
  const ip = getClientIp(request);
  const rate = checkRateLimit("messages-post", ip, 60, 60 * 1000);
  if (!rate.allowed) {
    return errorResponse("Too many messages sent. Please slow down.", 429);
  }

  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;
  const { adminClient, user, role } = authResult.context;
  if (role !== "manager" && role !== "platform_admin") {
    return errorResponse("An authorized workspace account is required.", 403);
  }

  let payload: unknown;
  try {
    const requestText = await request.text();
    payload = JSON.parse(requestText) as unknown;
  } catch {
    return errorResponse("Request body must be valid JSON.", 400);
  }

  if (!payload || typeof payload !== "object") {
    return errorResponse("Request body must be a JSON object containing client_id and body.", 400);
  }

  const requestData = payload as Record<string, unknown>;
  const nestedData = requestData.data && typeof requestData.data === "object"
    ? requestData.data as Record<string, unknown>
    : {};
  const client_id = requestData.client_id
    ?? requestData.clientId
    ?? nestedData.client_id
    ?? nestedData.clientId;
  const body = requestData.body
    ?? requestData.message
    ?? requestData.messageText
    ?? requestData.content
    ?? nestedData.body
    ?? nestedData.message
    ?? nestedData.messageText
    ?? nestedData.content;
  const replyToMessageId = requestData.reply_to_message_id
    ?? requestData.replyToMessageId
    ?? nestedData.reply_to_message_id
    ?? nestedData.replyToMessageId;
  const clientIdText = typeof client_id === "string"
    ? client_id.trim()
    : typeof client_id === "number"
      ? String(client_id)
      : "";
  const validClientId = clientIdPattern.test(clientIdText)
    && (typeof client_id !== "number" || Number.isSafeInteger(client_id));
  if (
    !validClientId
    || typeof body !== "string"
    || (replyToMessageId !== undefined && (typeof replyToMessageId !== "string" || !messageIdPattern.test(replyToMessageId)))
  ) {
    const clientIdStatus = typeof client_id === "string"
      ? client_id.trim() ? "non-empty string" : "empty string"
      : client_id === null ? "null" : typeof client_id;
    const bodyStatus = typeof body === "string"
      ? body.trim() ? "non-empty string" : "empty string"
      : body === null ? "null" : typeof body;
    return errorResponse(
      `Invalid message payload: client_id must be a non-empty string (received ${clientIdStatus}); body must be a string (received ${bodyStatus}).`,
      400,
    );
  }

  const messageBody = body.trim();
  const clientId = /^\d+$/.test(clientIdText) ? Number(clientIdText) : clientIdText;
  if (!messageBody || messageBody.length > 4000) {
    return errorResponse("Message body must contain between 1 and 4,000 characters.", 400);
  }
  if (typeof clientId === "number" && !Number.isSafeInteger(clientId)) {
    return errorResponse("Client ID is outside the supported numeric range.", 400);
  }

  const { data: client, error: clientError } = await adminClient
    .from("clients")
    .select("id, document_set")
    .eq("id", clientId)
    .eq("manager_id", user.id)
    .abortSignal(AbortSignal.timeout(messageDatabaseTimeoutMs))
    .maybeSingle();
  if (clientError) {
    return errorResponse("Could not verify client ownership.", 500, {
      message: clientError.message,
      ...(clientError.code ? { code: clientError.code } : {}),
    });
  }
  if (!client) return errorResponse("That client does not belong to your workspace.", 404);

  const { data: conversation, error: conversationError } = await adminClient
    .from("conversations")
    .select("id")
    .eq("client_id", client.id)
    .eq("manager_id", user.id)
    .abortSignal(AbortSignal.timeout(messageDatabaseTimeoutMs))
    .maybeSingle();
  if (conversationError) {
    return errorResponse("Could not verify the client conversation.", 500, {
      message: conversationError.message,
      ...(conversationError.code ? { code: conversationError.code } : {}),
    });
  }
  if (!conversation) {
    return errorResponse("The client conversation is not set up. Apply the latest messaging migration.", 409);
  }

  const insertPayload: Record<string, unknown> = {
    conversation_id: conversation.id,
    client_id: client.id,
    sender_id: user.id,
    sender_role: "manager",
    sender_type: "manager",
    body: messageBody,
    content: messageBody,
  };
  if (typeof replyToMessageId === "string") {
    insertPayload.reply_to_message_id = replyToMessageId;
  }
  const messageColumns = requestData.includeInteractiveColumns === true
    ? "id, conversation_id, client_id, sender_id, sender_role, sender_type, body, content, created_at, manager_read_at, client_read_at, is_read, reply_to_message_id, forwarded_from_message_id, pinned_at"
    : "id, conversation_id, client_id, sender_id, sender_role, sender_type, body, content, created_at, manager_read_at, client_read_at, is_read";

  const { data, error } = await adminClient
    .from("client_messages")
    .insert(insertPayload)
    .select(messageColumns)
    .abortSignal(AbortSignal.timeout(messageDatabaseTimeoutMs))
    .single();

  if (error) {
    const status = error.code === "42501"
      ? 403
      : error.code === "23505"
        ? 409
        : error.code?.startsWith("22") || error.code?.startsWith("23")
          ? 400
          : 500;
    return errorResponse(error.message, status, {
      message: error.message,
      ...(error.code ? { code: error.code } : {}),
      ...(error.details ? { details: error.details } : {}),
      ...(error.hint ? { hint: error.hint } : {}),
    });
  }

  if (!data) return errorResponse("The database returned no message row after insertion.", 502);

  after(async () => {
    try {
      const { data: assignedRequests, error: assignedRequestsError } = await adminClient
        .from("accountant_document_requests")
        .select("accountant_id")
        .eq("manager_id", user.id)
        .eq("client_id", client.id);
      if (assignedRequestsError) throw assignedRequestsError;

      const recipientIds = new Set((assignedRequests ?? []).map((request) => request.accountant_id));
      if (recipientIds.size === 0) {
        const connected = await resolveConnectedAccountantForWorkspace(adminClient, user.id, {
          fallbackToSingleConnectedAccountant: true,
        });
        if (connected.error) throw connected.error;
        if (connected.accountantId) recipientIds.add(connected.accountantId);
      }
      if (recipientIds.size === 0) return;

      const managerName = typeof user.user_metadata?.full_name === "string" && user.user_metadata.full_name.trim()
        ? user.user_metadata.full_name.trim()
        : user.email?.split("@")[0] || "Manager";
      const insertedMessageId = (data as unknown as { id?: string }).id ?? `${Date.now()}`;
      const pushCopy = formatMessagePushCopy(
        managerName,
        messageBody,
        typeof client.document_set === "string" ? client.document_set : null,
      );
      await sendWorkspaceNotificationPushes(
        adminClient,
        user.id,
        [...recipientIds].map((recipientId) => ({
          id: `${insertedMessageId}:${recipientId}`,
          recipient_id: recipientId,
          sender_id: user.id,
          type: "message",
          title: pushCopy.title,
          message: pushCopy.body,
          related_message_id: insertedMessageId,
          target_url: `/accountant?workspaceId=${encodeURIComponent(user.id)}&view=messages&clientId=${encodeURIComponent(String(client.id))}`,
          persistDeliveryStatus: false,
        })),
      );
    } catch (pushError: unknown) {
      console.error("Could not send accountant push notification for manager message:", pushError);
    }
  });

  return Response.json({ data, error: null }, { status: 201 });
}
