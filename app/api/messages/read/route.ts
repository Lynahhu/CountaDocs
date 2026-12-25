import { getRequestAuthContext } from "@/lib/manager-auth-server";

const clientIdPattern = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+)$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function databaseErrorResponse(operation: string, error: { code?: string; message: string }) {
  console.error(`Could not ${operation} client messages:`, error);
  const code = error.code ? ` (${error.code})` : "";
  const details = process.env.NODE_ENV === "development"
    ? `: ${error.message.replace(/\s+/g, " ").slice(0, 240)}`
    : "";
  return Response.json(
    { error: `Could not ${operation} client messages${code}${details}. Check the server logs and try again.` },
    { status: 500 },
  );
}

export async function PATCH(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, user, role } = authResult.context;
  if (role !== "manager" && role !== "platform_admin") {
    return Response.json({ error: "An authorized workspace account is required." }, { status: 403 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  if (!isRecord(payload)) {
    return Response.json({ error: "Choose a valid client conversation." }, { status: 400 });
  }

  const rawClientId = payload.clientId;
  const clientId = typeof rawClientId === "string"
    ? rawClientId.trim()
    : typeof rawClientId === "number" && Number.isSafeInteger(rawClientId)
      ? String(rawClientId)
      : "";
  if (!clientIdPattern.test(clientId)) {
    return Response.json({ error: "Choose a valid client conversation." }, { status: 400 });
  }

  const { data: client, error: clientError } = await adminClient
    .from("clients")
    .select("id")
    .eq("id", clientId)
    .eq("manager_id", user.id)
    .abortSignal(AbortSignal.timeout(15_000))
    .maybeSingle();
  if (clientError) return databaseErrorResponse("verify", clientError);
  if (!client) return Response.json({ error: "That conversation is not in your workspace." }, { status: 404 });

  const { data: updatedMessages, error: updateError } = await adminClient
    .from("client_messages")
    .update({ manager_read_at: new Date().toISOString() })
    .eq("client_id", client.id)
    .or(`sender_id.neq.${user.id},sender_role.neq.manager`)
    .is("manager_read_at", null)
    .select("id")
    .abortSignal(AbortSignal.timeout(15_000));
  if (updateError) return databaseErrorResponse("mark as read", updateError);

  return Response.json({
    data: { readCount: updatedMessages?.length ?? 0 },
    error: null,
  });
}
