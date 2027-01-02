import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { getRequestAuthContext, getServerConfig } from "@/lib/manager-auth-server";
import { resolveTrustedOrigin } from "@/lib/security";
import { buildWorkspaceQrDataUrl, isMissingColumnError } from "@/lib/workspace-access-server";
import { syncExistingClientRequestsForAccountant } from "@/lib/client-accountant-sync";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function databaseErrorResponse(operation: string, error: { code?: string; message: string }) {
  console.error(`Could not ${operation} workspace pairing:`, {
    code: error.code ?? null,
    message: error.message,
  });
  return Response.json(
    { error: `Could not ${operation} workspace pairing${error.code ? ` (${error.code})` : ""}.` },
    { status: 500 },
  );
}

export async function POST(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const { accessToken, adminClient, user, roles } = authResult.context;
  if (!roles.includes("accountant") && !roles.includes("manager")) {
    return Response.json({ error: "Sign in with an accountant account to join a workspace." }, { status: 403 });
  }

  const ipRate = checkRateLimit("accountant-invitation-join-ip", getClientIp(request), 20, 15 * 60 * 1000);
  const userRate = checkRateLimit("accountant-invitation-join-user", user.id, 10, 15 * 60 * 1000);
  if (!ipRate.allowed || !userRate.allowed) {
    const retryAfterSeconds = Math.max(ipRate.retryAfterSeconds, userRate.retryAfterSeconds);
    return Response.json(
      { error: "Too many invitation attempts. Please wait before trying again." },
      { status: 429, headers: { "Retry-After": String(retryAfterSeconds) } },
    );
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }

  const rawCode = isRecord(payload) && typeof payload.code === "string" ? payload.code : "";
  const code = rawCode.replace(/[\s-]/g, "").toUpperCase();
  const pairingWorkspaceId = isRecord(payload) && payload.pairingWorkspaceId !== undefined
    ? payload.pairingWorkspaceId
    : null;
  if (!/^[A-Z0-9]{8}$/.test(code)) {
    return Response.json({ error: "Enter the 8-character Manager code in XXXX-XXXX format." }, { status: 400 });
  }
  if (pairingWorkspaceId !== null && (
    typeof pairingWorkspaceId !== "string" || !uuidPattern.test(pairingWorkspaceId)
  )) {
    return Response.json({ error: "The QR code contains an invalid workspace ID." }, { status: 400 });
  }

  const tokenHash = createHash("sha256").update(code, "utf8").digest("hex");
  const formattedCode = `${code.slice(0, 4)}-${code.slice(4)}`;
  const invitationLookup = await adminClient
    .from("manager_accountant_invitations")
    .select("manager_id")
    .eq("token_hash", tokenHash)
    .maybeSingle();
  if (invitationLookup.error) {
    return databaseErrorResponse("look up the invitation for", invitationLookup.error);
  }

  let codeWorkspaceId = invitationLookup.data?.manager_id ?? null;
  if (!codeWorkspaceId) {
    const workspaceCodeLookup = await adminClient
      .from("workspace_codes")
      .select("manager_id")
      .eq("is_active", true)
      .in("code", [code, formattedCode])
      .limit(1)
      .maybeSingle();
    if (workspaceCodeLookup.error) {
      return databaseErrorResponse("look up the access code for", workspaceCodeLookup.error);
    }
    codeWorkspaceId = workspaceCodeLookup.data?.manager_id ?? null;
  }
  if (
    typeof pairingWorkspaceId === "string"
    && codeWorkspaceId
    && codeWorkspaceId !== pairingWorkspaceId
  ) {
    return Response.json(
      { error: "This QR code's access code does not match its workspace ID. Scan a current code from the Manager." },
      { status: 409 },
    );
  }

  let managerId: unknown;
  if (invitationLookup.data) {
    const targeted = await adminClient.rpc("redeem_manager_accountant_invitation", {
      p_user_id: user.id,
      p_token_hash: tokenHash,
    });
    if (targeted.error) {
      console.error("Could not redeem the Manager workspace invitation:", targeted.error);
      if (targeted.error.code === "P0001") {
        return Response.json(
          { error: "This invitation is invalid, expired, revoked, or already used." },
          { status: 400 },
        );
      }
      return databaseErrorResponse("redeem the invitation for", targeted.error);
    }
    managerId = targeted.data;
  } else {
    const config = getServerConfig();
    if (!config) {
      return Response.json({ error: "Authentication is not configured on the server." }, { status: 500 });
    }
    const authenticatedClient = createClient(config.url, config.anonKey, {
      auth: { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false },
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
    });
    const permanent = await authenticatedClient.rpc("redeem_workspace_accountant_access", {
      p_code: `${code.slice(0, 4)}-${code.slice(4)}`,
    });
    if (permanent.error) {
      console.error("Could not redeem Manager workspace access:", permanent.error);
      if (
        permanent.error.code !== "P0001"
        || permanent.error.message !== "Invalid workspace access code"
      ) {
        return Response.json(
          { error: "Could not verify this workspace code right now. Please try again later." },
          { status: 500 },
        );
      }
      return Response.json(
        { error: "This code is invalid, inactive, expired, or revoked. Check it with your manager and try again." },
        { status: 400 },
      );
    }
    managerId = permanent.data;
  }
  if (typeof managerId !== "string" || !uuidPattern.test(managerId)) {
    return Response.json({ error: "The database did not confirm the workspace membership." }, { status: 500 });
  }
  if (typeof pairingWorkspaceId === "string" && managerId !== pairingWorkspaceId) {
    return Response.json(
      { error: "The redeemed code joined a different workspace than the QR code specified." },
      { status: 409 },
    );
  }

  const { data: confirmedMembership, error: membershipError } = await adminClient
    .from("workspace_members")
    .select("manager_id, user_id, role")
    .eq("manager_id", managerId)
    .eq("user_id", user.id)
    .maybeSingle();
  if (membershipError) {
    return databaseErrorResponse("confirm membership for", membershipError);
  }
  if (
    confirmedMembership?.manager_id !== managerId
    || confirmedMembership.user_id !== user.id
    || confirmedMembership.role !== "accountant"
  ) {
    return Response.json(
      { error: "The database did not confirm Accountant membership in the selected Manager workspace." },
      { status: 500 },
    );
  }

  const invitationUrl = new URL("/accountant", resolveTrustedOrigin(request));
  invitationUrl.searchParams.set("join", "1");
  invitationUrl.searchParams.set("invite", formattedCode);
  invitationUrl.searchParams.set("pairingWorkspaceId", managerId);
  const { data: storedInvite } = await adminClient
    .from("manager_accountant_invitations")
    .select("qr_code")
    .eq("manager_id", managerId)
    .eq("token_hash", tokenHash)
    .maybeSingle();
  const qrCode = storedInvite?.qr_code || await buildWorkspaceQrDataUrl(invitationUrl.toString());

  const { error: memberUpdateError } = await adminClient
    .from("workspace_members")
    .update({
      joined_access_code: formattedCode,
      joined_qr_code: qrCode,
    })
    .eq("manager_id", managerId)
    .eq("user_id", user.id);
  if (memberUpdateError && !isMissingColumnError(memberUpdateError)) {
    console.warn("Could not store the connected access code on workspace_members:", memberUpdateError);
  }

  let syncWarning: string | null = null;
  if (roles.includes("accountant") && user.email) {
    const syncResult = await syncExistingClientRequestsForAccountant(adminClient, {
      managerId,
      accountantId: user.id,
    });
    if (syncResult.error) {
      console.error("Could not synchronize client requests after Accountant joined the workspace:", syncResult.error);
      syncWarning = "You joined the workspace, but existing client requests could not be synchronized. Ask the Manager to retry the connection.";
    } else if (syncResult.failedCount > 0) {
      console.error("Some client requests could not be synchronized after Accountant joined the workspace:", {
        managerId,
        accountantId: user.id,
        failedCount: syncResult.failedCount,
      });
      syncWarning = "You joined the workspace, but some client requests could not be synchronized. Ask the Manager to retry the connection.";
    } else if (syncResult.requiresAssignment) {
      syncWarning = "You joined the workspace. The Manager must assign each client request to an Accountant.";
    }
  }

  return Response.json(
    { data: { managerId, workspaceId: managerId, ...(syncWarning ? { syncWarning } : {}) } },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
}
