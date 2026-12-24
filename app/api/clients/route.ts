import { getRequestAuthContext, isValidEmail } from "@/lib/manager-auth-server";
import { syncClientRequestToAccountant } from "@/lib/client-accountant-sync";

type ClientInput = {
  id?: string;
  name: string;
  companyName: string;
  email: string;
  phone: string;
  documentSet: string;
  accountantId?: string;
  accountantEmail?: string;
};

const clientUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidClientId(id: string) {
  return clientUuidPattern.test(id)
    || /^\d+$/.test(id);
}

async function getAuthorizedContext(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult;

  const { role } = authResult.context;
  if (role !== "manager" && role !== "platform_admin") {
    return {
      response: Response.json({ error: "An authorized workspace account is required." }, { status: 403 }),
    };
  }
  return authResult;
}

async function readJsonObject(request: Request) {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return { response: Response.json({ error: "Request body must be valid JSON." }, { status: 400 }) };
  }

  if (!isRecord(payload)) {
    return { response: Response.json({ error: "Invalid client details." }, { status: 400 }) };
  }
  return { payload };
}

function parseClientInput(payload: Record<string, unknown>): ClientInput | null {
  const name = typeof payload.name === "string" ? payload.name.trim() : "";
  const companyName = typeof payload.company_name === "string" ? payload.company_name.trim() : "";
  const email = typeof payload.email === "string" ? payload.email.trim() : "";
  const phone = typeof payload.phone === "string" ? payload.phone.trim() : "";
  const documentSet = typeof payload.document_set === "string" ? payload.document_set.trim() : "";
  const id = typeof payload.id === "string" ? payload.id.trim() : undefined;
  const accountantId = typeof payload.accountant_id === "string" && payload.accountant_id.trim()
    ? payload.accountant_id.trim()
    : undefined;
  const accountantEmail = typeof payload.accountant_email === "string" && payload.accountant_email.trim()
    ? payload.accountant_email.trim()
    : undefined;

  if (
    !name
    || !companyName
    || !isValidEmail(email)
    || !/^\+[1-9]\d{6,14}$/.test(phone)
    || !documentSet
    || (payload.id !== undefined && !isValidClientId(id ?? ""))
    || (accountantId !== undefined && !clientUuidPattern.test(accountantId))
  ) {
    return null;
  }

  return { id, name, companyName, email, phone, documentSet, accountantId, accountantEmail };
}

function databaseErrorResponse(operation: string, error: { code?: string; message: string }) {
  console.error(`Could not ${operation} client records:`, error);

  if (error.code === "23505") {
    return Response.json({ error: "A client with this email is already registered." }, { status: 409 });
  }
  if (error.code === "42P01" || error.code === "PGRST205") {
    return Response.json(
      { error: "The clients table is missing. Apply the client notifications migration in Supabase, then try again." },
      { status: 503 },
    );
  }
  if (error.code === "42703" || error.code === "PGRST204") {
    return Response.json(
      { error: "The client deadline database migration is missing. Apply supabase/migrations/20261208000000_client_submission_deadlines.sql in Supabase after the client documents migration, then try again." },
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
    { error: `Could not ${operation} client records${code}${developmentDetails}. Check the server logs and try again.` },
    { status: 500 },
  );
}

function isMissingDeadlineSchema(error: { code?: string; message: string }) {
  return (error.code === "42703" || error.code === "PGRST204")
    && /deadline/i.test(error.message);
}

export async function GET(request: Request) {
  const authResult = await getAuthorizedContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, user } = authResult.context;
  const { data, error } = await adminClient
    .from("clients")
    .select("id, name, company_name, email, phone, document_set, requests, deadline_at, deadline_notification_status, deadline_notification_last_error")
    .eq("manager_id", user.id)
    .order("created_at", { ascending: false })
    .limit(50)
    .abortSignal(AbortSignal.timeout(30_000));

  if (error && isMissingDeadlineSchema(error)) {
    const fallback = await adminClient
      .from("clients")
      .select("id, name, company_name, email, phone, document_set, requests")
      .eq("manager_id", user.id)
      .order("created_at", { ascending: false })
      .limit(50)
      .abortSignal(AbortSignal.timeout(30_000));

    if (fallback.error) return databaseErrorResponse("load", fallback.error);
    return Response.json({
      data: (fallback.data ?? []).map((client) => ({
        ...client,
        id: String(client.id),
        deadline_at: null,
        deadline_notification_status: null,
        deadline_notification_last_error: null,
      })),
      error: null,
      deadlineSchemaMissing: true,
    }, { headers: { "Cache-Control": "no-store" } });
  }
  if (error) return databaseErrorResponse("load", error);
  return Response.json({
    data: (data ?? []).map((client) => ({ ...client, id: String(client.id) })),
    error: null,
    deadlineSchemaMissing: false,
  }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const authResult = await getAuthorizedContext(request);
  if ("response" in authResult) return authResult.response;

  const bodyResult = await readJsonObject(request);
  if ("response" in bodyResult) return bodyResult.response;
  const existingClientId = typeof bodyResult.payload.existing_client_id === "string"
    ? bodyResult.payload.existing_client_id.trim()
    : "";
  if (existingClientId) {
    if (!isValidClientId(existingClientId)) {
      return Response.json({ error: "Choose a valid existing client." }, { status: 400 });
    }
    const documentSet = typeof bodyResult.payload.document_set === "string"
      ? bodyResult.payload.document_set.trim()
      : "";
    if (!documentSet) return Response.json({ error: "Choose a document set." }, { status: 400 });
    const { adminClient, user } = authResult.context;
    const existingResult = await adminClient
      .from("clients")
      .select("id, name, company_name, email")
      .eq("id", existingClientId)
      .eq("manager_id", user.id)
      .maybeSingle();
    if (existingResult.error) return databaseErrorResponse("load", existingResult.error);
    if (!existingResult.data) return Response.json({ error: "That client is not in this workspace." }, { status: 404 });
    const accountantId = typeof bodyResult.payload.accountant_id === "string"
      ? bodyResult.payload.accountant_id.trim()
      : undefined;
    const updateResult = await adminClient
      .from("clients")
      .update({ document_set: documentSet })
      .eq("id", existingClientId)
      .eq("manager_id", user.id);
    if (updateResult.error) return databaseErrorResponse("save", updateResult.error);
    await syncClientRequestToAccountant(adminClient, {
      managerId: user.id,
      clientId: Number(existingClientId),
      clientEmail: existingResult.data.email,
      documentSet,
      deadlineAt: null,
      accountantId,
    });
    return Response.json({ data: { id: String(existingResult.data.id) }, error: null }, { status: 200 });
  }
  const input = parseClientInput(bodyResult.payload);
  if (!input) {
    return Response.json({ error: "Enter valid client details and an international phone number." }, { status: 400 });
  }

  const { adminClient, user } = authResult.context;
  const { data, error } = await adminClient
    .from("clients")
    .insert({
      manager_id: user.id,
      name: input.name,
      company_name: input.companyName,
      email: input.email,
      phone: input.phone,
      document_set: input.documentSet,
      requests: 1,
    })
    .select("id")
    .abortSignal(AbortSignal.timeout(30_000))
    .single();

  if (error) return databaseErrorResponse("save", error);
  if (!data || data.id === null || data.id === undefined) {
    return Response.json({ error: "The database returned no saved client ID." }, { status: 502 });
  }
  await syncClientRequestToAccountant(adminClient, {
    managerId: user.id,
    clientId: Number(data.id),
    clientEmail: input.email,
    documentSet: input.documentSet,
    deadlineAt: null,
    accountantId: input.accountantId,
    accountantEmail: input.accountantEmail,
  });
  return Response.json({ data: { id: String(data.id) }, error: null }, { status: 201 });
}

export async function PATCH(request: Request) {
  const authResult = await getAuthorizedContext(request);
  if ("response" in authResult) return authResult.response;

  const bodyResult = await readJsonObject(request);
  if ("response" in bodyResult) return bodyResult.response;
  const input = parseClientInput(bodyResult.payload);
  if (!input?.id) {
    return Response.json({ error: "Enter a valid client ID and client details." }, { status: 400 });
  }

  const { adminClient, user } = authResult.context;
  const { data, error } = await adminClient
    .from("clients")
    .update({
      name: input.name,
      company_name: input.companyName,
      email: input.email,
      phone: input.phone,
      document_set: input.documentSet,
    })
    .eq("id", input.id)
    .eq("manager_id", user.id)
    .select("id, deadline_at")
    .abortSignal(AbortSignal.timeout(30_000))
    .maybeSingle();

  if (error) return databaseErrorResponse("update", error);
  if (!data) return Response.json({ error: "That client record was not found in your workspace." }, { status: 404 });
  await syncClientRequestToAccountant(adminClient, {
    managerId: user.id,
    clientId: Number(data.id),
    clientEmail: input.email,
    documentSet: input.documentSet,
    deadlineAt: typeof data.deadline_at === "string" ? data.deadline_at : null,
    accountantId: input.accountantId,
    accountantEmail: input.accountantEmail,
  });
  return Response.json({ data: { id: String(data.id) }, error: null });
}

export async function DELETE(request: Request) {
  const authResult = await getAuthorizedContext(request);
  if ("response" in authResult) return authResult.response;

  const bodyResult = await readJsonObject(request);
  if ("response" in bodyResult) return bodyResult.response;
  const id = typeof bodyResult.payload.id === "string" ? bodyResult.payload.id.trim() : "";
  if (!isValidClientId(id)) {
    return Response.json({ error: "Enter a valid client ID." }, { status: 400 });
  }

  const { adminClient, user } = authResult.context;
  const { data, error } = await adminClient
    .from("clients")
    .delete()
    .eq("id", id)
    .eq("manager_id", user.id)
    .select("id")
    .abortSignal(AbortSignal.timeout(30_000))
    .maybeSingle();

  if (error) return databaseErrorResponse("delete", error);
  if (!data) return Response.json({ error: "That client record was not found in your workspace." }, { status: 404 });
  return Response.json({ data: { id: String(data.id) }, error: null });
}
