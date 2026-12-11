import { createHash, randomInt } from "node:crypto";
import { checkRateLimit } from "@/lib/rate-limit";
import { resolveTrustedOrigin } from "@/lib/security";
import { getWorkspaceTeamContext } from "@/lib/workspace-team-server";

const invitationDaysValid = 7;
const invitationMaximumUses = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function databaseErrorResponse(operation: string, error: { code?: string; message: string }) {
  console.error(`Could not ${operation} accountant invitations:`, error);
  return Response.json(
    { error: `Could not ${operation} accountant invitations${error.code ? ` (${error.code})` : ""}.` },
    { status: 500 },
  );
}

export async function GET(request: Request) {
  const authResult = await getWorkspaceTeamContext(request, true);
  if ("response" in authResult) return authResult.response;

  const { adminClient, managerId } = authResult.context;
  const { data, error } = await adminClient
    .from("manager_accountant_invitations")
    .select("id, expires_at, max_uses, uses_count, revoked_at, created_at")
    .eq("manager_id", managerId)
    .order("created_at", { ascending: false })
    .limit(25);
  if (error) return databaseErrorResponse("load", error);

  return Response.json({ data: data ?? [] }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const authResult = await getWorkspaceTeamContext(request, true);
  if ("response" in authResult) return authResult.response;

  const { adminClient, managerId } = authResult.context;
  const rate = checkRateLimit("accountant-invitation-create", managerId, 10, 60 * 60 * 1000);
  if (!rate.allowed) {
    return Response.json(
      { error: "Too many invitations created. Please try again later." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

  const code = randomInt(0, 100_000_000).toString().padStart(8, "0");
  const tokenHash = createHash("sha256").update(code, "utf8").digest("hex");
  const expiresAt = new Date(Date.now() + invitationDaysValid * 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await adminClient
    .from("manager_accountant_invitations")
    .insert({
      manager_id: managerId,
      token_hash: tokenHash,
      expires_at: expiresAt,
      max_uses: invitationMaximumUses,
    })
    .select("id, expires_at, max_uses, uses_count, created_at")
    .single();
  if (error) return databaseErrorResponse("create", error);

  const invitationUrl = new URL("/", resolveTrustedOrigin(request));
  invitationUrl.searchParams.set("role", "accountant");
  invitationUrl.searchParams.set("invite", code);

  return Response.json(
    { data, code, invitationUrl: invitationUrl.toString() },
    { status: 201, headers: { "Cache-Control": "no-store" } },
  );
}

export async function DELETE(request: Request) {
  const authResult = await getWorkspaceTeamContext(request, true);
  if ("response" in authResult) return authResult.response;

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  const invitationId = isRecord(payload) ? payload.id : null;
  if (
    typeof invitationId !== "string"
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(invitationId)
  ) {
    return Response.json({ error: "A valid invitation ID is required." }, { status: 400 });
  }

  const { adminClient, managerId } = authResult.context;
  const { data, error } = await adminClient
    .from("manager_accountant_invitations")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", invitationId)
    .eq("manager_id", managerId)
    .is("revoked_at", null)
    .select("id")
    .maybeSingle();
  if (error) return databaseErrorResponse("revoke", error);
  if (!data) return Response.json({ error: "The invitation is not active in your workspace." }, { status: 404 });

  return Response.json({ data });
}
