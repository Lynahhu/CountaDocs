import { createHash, randomInt } from "node:crypto";
import { isValidEmail, normalizeEmail } from "@/lib/manager-auth-server";
import { checkRateLimit } from "@/lib/rate-limit";
import { resolveTrustedOrigin } from "@/lib/security";
import { buildWorkspaceQrDataUrl, isMissingColumnError } from "@/lib/workspace-access-server";
import { getWorkspaceTeamContext } from "@/lib/workspace-team-server";

const invitationPermanentExpiry = "2099-12-31T23:59:59.000Z";
const invitationMaximumUses = 1;
const invitationCodeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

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
  let { data, error } = await adminClient
    .from("manager_accountant_invitations")
    .select("id, invitee_email, access_code, qr_code, expires_at, max_uses, uses_count, revoked_at, created_at")
    .eq("manager_id", managerId)
    .order("created_at", { ascending: false })
    .limit(25);
  if (error && isMissingColumnError(error)) {
    const fallback = await adminClient
      .from("manager_accountant_invitations")
      .select("id, invitee_email, expires_at, max_uses, uses_count, revoked_at, created_at")
      .eq("manager_id", managerId)
      .order("created_at", { ascending: false })
      .limit(25);
    data = (fallback.data ?? []).map((row) => ({ ...row, access_code: null, qr_code: null }));
    error = fallback.error;
  }
  if (error) return databaseErrorResponse("load", error);

  return Response.json({ data: data ?? [] }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const authResult = await getWorkspaceTeamContext(request, true);
  if ("response" in authResult) return authResult.response;

  const { adminClient, managerId } = authResult.context;
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  const rawEmail = isRecord(payload) ? payload.email : null;
  if (typeof rawEmail !== "string" || rawEmail.length > 254) {
    return Response.json({ error: "A valid accountant email is required." }, { status: 400 });
  }
  const inviteeEmail = normalizeEmail(rawEmail);
  if (!isValidEmail(inviteeEmail)) {
    return Response.json({ error: "A valid accountant email is required." }, { status: 400 });
  }

  const rate = checkRateLimit("accountant-invitation-create", managerId, 10, 60 * 60 * 1000);
  if (!rate.allowed) {
    return Response.json(
      { error: "Too many invitations created. Please try again later." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

  const code = Array.from({ length: 8 }, () =>
    invitationCodeAlphabet.charAt(randomInt(0, invitationCodeAlphabet.length))
  ).join("");
  const formattedCode = `${code.slice(0, 4)}-${code.slice(4)}`;
  const tokenHash = createHash("sha256").update(code, "utf8").digest("hex");
  const invitationUrl = new URL("/accountant", resolveTrustedOrigin(request));
  invitationUrl.searchParams.set("join", "1");
  invitationUrl.searchParams.set("invite", formattedCode);
  invitationUrl.searchParams.set("pairingWorkspaceId", managerId);
  const qrCode = await buildWorkspaceQrDataUrl(invitationUrl.toString());

  let { data, error } = await adminClient
    .from("manager_accountant_invitations")
    .insert({
      manager_id: managerId,
      invitee_email: inviteeEmail,
      token_hash: tokenHash,
      access_code: formattedCode,
      qr_code: qrCode,
      expires_at: invitationPermanentExpiry,
      max_uses: invitationMaximumUses,
    })
    .select("id, invitee_email, access_code, qr_code, expires_at, max_uses, uses_count, created_at")
    .single();
  if (error && isMissingColumnError(error)) {
    const fallback = await adminClient
      .from("manager_accountant_invitations")
      .insert({
        manager_id: managerId,
        invitee_email: inviteeEmail,
        token_hash: tokenHash,
        expires_at: invitationPermanentExpiry,
        max_uses: invitationMaximumUses,
      })
      .select("id, invitee_email, expires_at, max_uses, uses_count, created_at")
      .single();
    data = fallback.data ? { ...fallback.data, access_code: formattedCode, qr_code: qrCode } : null;
    error = fallback.error;
  }
  if (error) return databaseErrorResponse("create", error);

  return Response.json(
    { data, code: formattedCode, qrCode, invitationUrl: invitationUrl.toString() },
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
