import { getRequestAuthContext } from "@/lib/manager-auth-server";
import { checkRateLimit } from "@/lib/rate-limit";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidClientId(value: unknown): value is string {
  return typeof value === "string"
    && (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
      || /^\d+$/.test(value));
}

function databaseErrorResponse(error: { code?: string; message: string }) {
  console.error("Could not save client reminder:", error);

  if (error.code === "42P01" || error.code === "PGRST205") {
    return Response.json(
      { error: "The client reminders table is missing. Apply the client reminders migration in Supabase, then try again." },
      { status: 503 },
    );
  }
  if (error.code === "42501") {
    return Response.json(
      { error: "The database denied access. Verify the server Supabase service-role key is correct for this project." },
      { status: 503 },
    );
  }

  const code = error.code ? ` (${error.code})` : "";
  const developmentDetails = process.env.NODE_ENV === "development"
    ? `: ${error.message.replace(/\s+/g, " ").slice(0, 240)}`
    : "";
  return Response.json(
    { error: `Could not save the client reminder${code}${developmentDetails}. Check the server logs and try again.` },
    { status: 500 },
  );
}

export async function POST(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, user, role } = authResult.context;
  if (role !== "manager" && role !== "platform_admin") {
    return Response.json({ error: "An authorized workspace account is required." }, { status: 403 });
  }
  const rate = checkRateLimit("client-reminder-write", user.id, 30, 60 * 60 * 1000);
  if (!rate.allowed) {
    return Response.json(
      { error: "Too many reminders were scheduled. Please try again later." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  if (!isRecord(payload)) {
    return Response.json({ error: "Invalid reminder details." }, { status: 400 });
  }

  const clientId = payload.clientId;
  const message = typeof payload.message === "string" ? payload.message.trim() : "";
  const scheduledAt = typeof payload.scheduledAt === "string" ? new Date(payload.scheduledAt) : null;
  if (
    !isValidClientId(clientId)
    || !message
    || message.length > 2000
    || !scheduledAt
    || !Number.isFinite(scheduledAt.getTime())
    || scheduledAt.getTime() <= Date.now()
  ) {
    return Response.json({ error: "Enter a valid client, reminder message, and future date and time." }, { status: 400 });
  }

  const { data: client, error: clientError } = await adminClient
    .from("clients")
    .select("id")
    .eq("id", clientId)
    .eq("manager_id", user.id)
    .abortSignal(AbortSignal.timeout(8_000))
    .maybeSingle();
  if (clientError) return databaseErrorResponse(clientError);
  if (!client) {
    return Response.json({ error: "The client was not found in your workspace." }, { status: 404 });
  }

  const { data, error } = await adminClient
    .from("client_reminders")
    .insert({
      manager_id: user.id,
      client_id: String(client.id),
      scheduled_at: scheduledAt.toISOString(),
      message,
    })
    .select("id")
    .abortSignal(AbortSignal.timeout(8_000))
    .single();
  if (error) return databaseErrorResponse(error);
  if (!data) {
    return Response.json({ error: "The database returned no saved reminder." }, { status: 502 });
  }
  return Response.json({ data: { id: data.id }, error: null }, { status: 201 });
}
