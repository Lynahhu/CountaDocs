import { getRequestAuthContext } from "@/lib/manager-auth-server";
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
    .abortSignal(AbortSignal.timeout(8_000));
  if (conversationError) {
    return errorResponse("Could not load workspace conversations.", 500, {
      message: conversationError.message,
      ...(conversationError.code ? { code: conversationError.code } : {}),
    });
  }

  const conversationIds = (conversations ?? []).map((conversation) => conversation.id);
  if (conversationIds.length === 0) {
    return Response.json(
      { data: [], error: null, interactiveActionsAvailable: true },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  const initialMessages = await adminClient
    .from("client_messages")
    .select(interactiveMessageColumns)
    .in("conversation_id", conversationIds)
    .order("created_at", { ascending: true })
    .abortSignal(AbortSignal.timeout(10_000));
  let messageRows: unknown[] | null = initialMessages.data;
  let messageError = initialMessages.error;
  let interactiveActionsAvailable = true;

  if (messageError && isMissingInteractiveMessageColumns(messageError)) {
    const fallback = await adminClient
      .from("client_messages")
      .select(baseMessageColumns)
      .in("conversation_id", conversationIds)
      .order("created_at", { ascending: true })
      .abortSignal(AbortSignal.timeout(10_000));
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

  return Response.json(
    { data: messageRows ?? [], error: null, interactiveActionsAvailable },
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
    .abortSignal(AbortSignal.timeout(8_000))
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
    .abortSignal(AbortSignal.timeout(8_000))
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
    .abortSignal(AbortSignal.timeout(8_000))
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
    .select("id")
    .eq("id", clientId)
    .eq("manager_id", user.id)
    .abortSignal(AbortSignal.timeout(8_000))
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
    .abortSignal(AbortSignal.timeout(8_000))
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
    .abortSignal(AbortSignal.timeout(8_000))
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
  return Response.json({ data, error: null }, { status: 201 });
}
