import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { getRequestAuthContext, getServerConfig } from "@/lib/manager-auth-server";
import { resolveTrustedOrigin } from "@/lib/security";
import { buildWorkspaceQrDataUrl, isMissingColumnError } from "@/lib/workspace-access-server";
import { syncExistingClientRequestsForAccountant } from "@/lib/client-accountant-sync";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
  if (!/^[A-Z0-9]{8}$/.test(code)) {
    return Response.json({ error: "Enter the 8-character Manager code in XXXX-XXXX format." }, { status: 400 });
  }

  const tokenHash = createHash("sha256").update(code, "utf8").digest("hex");
  const targeted = await adminClient.rpc("redeem_manager_accountant_invitation", {
    p_user_id: user.id,
    p_token_hash: tokenHash,
  });
  let managerId = targeted.data;
  if (targeted.error || typeof managerId !== "string") {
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
      console.error("Could not redeem accountant workspace access:", targeted.error, permanent.error);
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
  if (typeof managerId !== "string") {
    return Response.json({ error: "The database did not confirm the workspace membership." }, { status: 500 });
  }

  const formattedCode = `${code.slice(0, 4)}-${code.slice(4)}`;
  const invitationUrl = new URL("/", resolveTrustedOrigin(request));
  invitationUrl.searchParams.set("role", "accountant");
  invitationUrl.searchParams.set("invite", formattedCode);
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
    { data: { managerId, ...(syncWarning ? { syncWarning } : {}) } },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
}
