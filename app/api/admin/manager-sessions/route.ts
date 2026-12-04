import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import {
  findAuthUserIdByEmail,
  getManagerAccountRole,
  getRequestAuthContext,
  isPlatformAdmin,
  isValidEmail,
  normalizeEmail,
  revokeActiveManagerSessions,
} from "@/lib/manager-auth-server";

export async function POST(request: Request) {
  const ipLimit = checkRateLimit("admin-manager-session-revoke", getClientIp(request), 30, 15 * 60 * 1000);
  if (!ipLimit.allowed) {
    return Response.json({ error: "Too many requests." }, { status: 429 });
  }

  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const adminEmail = authResult.context.user.email;
  if (!adminEmail) {
    return Response.json({ error: "A verified email account is required." }, { status: 401 });
  }

  const { allowed: isAdmin, error: adminError } = await isPlatformAdmin(
    authResult.context.adminClient,
    adminEmail,
  );
  if (adminError) {
    console.error("Could not check platform administrator access:", adminError);
    return Response.json({ error: "Could not verify administrator access." }, { status: 500 });
  }
  if (!isAdmin) {
    return Response.json({ error: "Administrator access is required." }, { status: 403 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  const emailValue = payload && typeof payload === "object"
    ? (payload as Record<string, unknown>).email
    : null;
  if (typeof emailValue !== "string" || !isValidEmail(emailValue.trim())) {
    return Response.json({ error: "Enter a valid manager email address." }, { status: 400 });
  }

  const email = normalizeEmail(emailValue);
  const { role, error: roleError } = await getManagerAccountRole(authResult.context.adminClient, email);
  if (roleError) {
    console.error("Could not verify the manager account before revoking sessions:", roleError);
    return Response.json({ error: "Could not verify manager access." }, { status: 500 });
  }
  if (role !== "manager") {
    return Response.json({ error: "That email is not an authorized manager account." }, { status: 404 });
  }

  const { userId: managerUserId, error: lookupError } = await findAuthUserIdByEmail(
    authResult.context.adminClient,
    email,
  );
  if (lookupError) {
    console.error("Could not find the manager's authentication account:", lookupError);
    return Response.json({ error: "Could not find the manager account." }, { status: 500 });
  }
  if (!managerUserId) {
    return Response.json({ revoked: true, email, sessionsRevoked: 0 });
  }

  const { count, error: revokeError } = await revokeActiveManagerSessions(
    authResult.context.adminClient,
    managerUserId,
    authResult.context.user.id,
  );
  if (revokeError) {
    console.error("Could not revoke the manager's active sessions:", revokeError);
    return Response.json({ error: "Could not revoke the manager's active sessions." }, { status: 500 });
  }

  return Response.json({
    revoked: true,
    email,
    sessionsRevoked: count,
  });
}
