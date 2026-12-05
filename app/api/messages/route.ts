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

function errorResponse(message: string, status: number, error?: MessageError) {
  return Response.json(
    { data: null, error: error ?? { message } },
    { status },
  );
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

  const insertPayload: Record<string, unknown> = {
    client_id: client.id,
    sender_id: user.id,
    sender_role: "manager",
    body: messageBody,
  };
  if (typeof replyToMessageId === "string") {
    insertPayload.reply_to_message_id = replyToMessageId;
  }
  const messageColumns = requestData.includeInteractiveColumns === true
    ? "id, client_id, sender_id, sender_role, body, created_at, manager_read_at, client_read_at, reply_to_message_id, forwarded_from_message_id, pinned_at"
    : "id, client_id, sender_id, sender_role, body, created_at, manager_read_at, client_read_at";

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
