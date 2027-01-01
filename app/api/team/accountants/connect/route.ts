import { checkRateLimit } from "@/lib/rate-limit";
import { getWorkspaceTeamContext } from "@/lib/workspace-team-server";
import { isValidEmail, normalizeEmail } from "@/lib/manager-auth-server";
import { isMissingColumnError } from "@/lib/workspace-access-server";
import { syncExistingClientRequestsForAccountant } from "@/lib/client-accountant-sync";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function databaseErrorResponse(operation: string, error: { code?: string; message: string }) {
  console.error(`Could not ${operation} Accountant connection:`, error);
  return Response.json(
    { error: `Could not ${operation} Accountant connection${error.code ? ` (${error.code})` : ""}.` },
    { status: 500 },
  );
}

function extractRawAccessCode(value: string) {
  const trimmed = value.trim();
  try {
    const parsedUrl = new URL(trimmed);
    const param = parsedUrl.searchParams.get("invite")
      || parsedUrl.searchParams.get("code")
      || parsedUrl.searchParams.get("accessCode");
    if (param) return param;
  } catch {
    // Plain code or JSON text.
  }
  try {
    const parsedJson = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsedJson && typeof parsedJson === "object") {
      if (typeof parsedJson.accessCode === "string") return parsedJson.accessCode;
      if (typeof parsedJson.code === "string") return parsedJson.code;
    }
  } catch {
    // Not JSON.
  }
  return trimmed;
}

function normalizeAccessCode(value: string) {
  const extracted = extractRawAccessCode(value);
  const characters = extracted.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!/^[A-Z2-9]{8}$/.test(characters)) return null;
  return `${characters.slice(0, 4)}-${characters.slice(4)}`;
}

export async function POST(request: Request) {
  const authResult = await getWorkspaceTeamContext(request, true);
  if ("response" in authResult) return authResult.response;
  const { adminClient, managerId, user } = authResult.context;
  if (managerId !== user.id) {
    return Response.json({ error: "Only the workspace manager can connect an Accountant." }, { status: 403 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return Response.json({ error: "Enter or scan the Accountant connection code." }, { status: 400 });
  }

  const body = payload as Record<string, unknown>;
  if (typeof body.accessCode !== "string") {
    return Response.json({ error: "Enter a valid 8-character connection code or QR code." }, { status: 400 });
  }
  const hasOptionalEmail = typeof body.email === "string" && body.email.trim().length > 0;
  if (hasOptionalEmail && (typeof body.email !== "string" || body.email.length > 254)) {
    return Response.json({ error: "Enter a valid Accountant email address." }, { status: 400 });
  }
  const email = hasOptionalEmail ? normalizeEmail(body.email as string) : null;
  if (email && !isValidEmail(email)) {
    return Response.json({ error: "Enter a valid Accountant email address." }, { status: 400 });
  }

  const accessCode = normalizeAccessCode(body.accessCode);
  if (!accessCode) {
    return Response.json({ error: "Enter a valid 8-character connection code or scan the Accountant QR code." }, { status: 400 });
  }

  const rate = checkRateLimit("accountant-connection-code", user.id, 30, 60 * 60 * 1000);
  if (!rate.allowed) {
    return Response.json(
      { error: "Too many connection attempts. Please try again later." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

  const { data: credential, error: credentialError } = await adminClient
    .from("accountant_workspace_credentials")
    .select("accountant_id, qr_code")
    .eq("access_code", accessCode)
    .maybeSingle();
  if (credentialError) return databaseErrorResponse("verify", credentialError);
  if (!credential || !uuidPattern.test(credential.accountant_id) || credential.accountant_id === managerId) {
    return Response.json(
      { error: "That connection code or QR code did not match an active Accountant account." },
      { status: 404 },
    );
  }

  const { data: accountResult, error: accountError } = await adminClient.auth.admin.getUserById(
    credential.accountant_id,
  );
  if (accountError) return databaseErrorResponse("verify", accountError);
  const accountant = accountResult.user;
  if (
    !accountant
    || !accountant.email
    || !accountant.email_confirmed_at
    || (email !== null && normalizeEmail(accountant.email) !== email)
  ) {
    return Response.json(
      {
        error: email !== null
          ? "The connection code and verified Accountant email did not match an active account."
          : "That connection code or QR code did not match a verified Accountant account.",
      },
      { status: 404 },
    );
  }

  const { data: profile, error: profileError } = await adminClient
    .from("profiles")
    .select("id, full_name, role")
    .eq("id", accountant.id)
    .maybeSingle();
  if (profileError) return databaseErrorResponse("verify", profileError);
  if (!profile || profile.role !== "accountant") {
    return Response.json(
      { error: "That connection code does not belong to an active Accountant account." },
      { status: 404 },
    );
  }

  const { data: existingMembership, error: membershipError } = await adminClient
    .from("workspace_members")
    .select("user_id")
    .eq("manager_id", managerId)
    .eq("user_id", accountant.id)
    .maybeSingle();
  if (membershipError) return databaseErrorResponse("load", membershipError);
  let alreadyConnected = Boolean(existingMembership);
  if (!existingMembership) {
    const { error: insertError } = await adminClient
      .from("workspace_members")
      .insert({ manager_id: managerId, user_id: accountant.id, role: "accountant" });
    if (insertError) {
      if (insertError.code !== "23505") return databaseErrorResponse("create", insertError);
      const { data: racedMembership, error: racedMembershipError } = await adminClient
        .from("workspace_members")
        .select("user_id")
        .eq("manager_id", managerId)
        .eq("user_id", accountant.id)
        .maybeSingle();
      if (racedMembershipError) return databaseErrorResponse("confirm", racedMembershipError);
      if (!racedMembership) return databaseErrorResponse("create", insertError);
      alreadyConnected = true;
    }
  }

  const { error: codeUpdateError } = await adminClient
    .from("workspace_members")
    .update({
      joined_access_code: accessCode,
      ...(credential.qr_code ? { joined_qr_code: credential.qr_code } : {}),
    })
    .eq("manager_id", managerId)
    .eq("user_id", accountant.id);
  if (codeUpdateError && !isMissingColumnError(codeUpdateError)) {
    console.warn("Could not store connection code metadata on workspace_members:", codeUpdateError);
  }

  const syncResult = await syncExistingClientRequestsForAccountant(adminClient, {
    managerId,
    accountantId: accountant.id,
  });
  if (syncResult.error) {
    return databaseErrorResponse("synchronize existing client requests for", syncResult.error);
  }
  if (syncResult.failedCount > 0) {
    console.error("Some existing client requests could not be synchronized after Accountant connection:", {
      managerId,
      accountantId: accountant.id,
      failedCount: syncResult.failedCount,
    });
  }

  return Response.json({
    data: {
      accountantId: accountant.id,
      name: profile.full_name?.trim() || accountant.email.split("@")[0],
      email: normalizeEmail(accountant.email),
      alreadyConnected,
      syncedClientRequestCount: syncResult.syncedCount,
      clientRequestSyncFailedCount: syncResult.failedCount,
      ...(syncResult.failedCount > 0
        ? { syncWarning: "The Accountant connected, but some existing client requests could not be synchronized." }
        : syncResult.requiresAssignment
          ? { syncWarning: "The Accountant connected. Assign each client to an Accountant in the Requests section to keep access scoped." }
          : {}),
    },
  }, { headers: { "Cache-Control": "no-store" } });
}
