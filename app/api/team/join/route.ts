import { createHash } from "node:crypto";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { getRequestAuthContext } from "@/lib/manager-auth-server";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function POST(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, user, roles } = authResult.context;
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
  if (!/^(?:\d{8}|[0-9A-F]{20})$/.test(code)) {
    return Response.json({ error: "Enter the 8-digit accountant invitation code." }, { status: 400 });
  }

  const tokenHash = createHash("sha256").update(code, "utf8").digest("hex");
  const { data: managerId, error } = await adminClient.rpc("redeem_manager_accountant_invitation", {
    p_user_id: user.id,
    p_token_hash: tokenHash,
  });
  if (error) {
    console.error("Could not redeem an accountant invitation:", error);
    const status = error.code === "42501" ? 403 : 400;
    return Response.json(
      { error: "This invitation is invalid, expired, revoked, fully used, or belongs to a different workspace." },
      { status },
    );
  }
  if (typeof managerId !== "string") {
    return Response.json({ error: "The database did not confirm the workspace membership." }, { status: 500 });
  }

  return Response.json({ data: { managerId } }, { status: 200, headers: { "Cache-Control": "no-store" } });
}
