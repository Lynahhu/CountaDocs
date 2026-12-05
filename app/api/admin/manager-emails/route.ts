import {
  findAuthUserIdByEmail,
  getRequestAuthContext,
  isPlatformAdmin,
  isValidEmail,
  normalizeEmail,
  revokeActiveManagerSessions,
} from "@/lib/manager-auth-server";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";

async function getAdminContext(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return { response: authResult.response };

  const email = authResult.context.user.email;
  if (!email) {
    return { response: Response.json({ error: "A verified email account is required." }, { status: 401 }) };
  }

  const { allowed, error } = await isPlatformAdmin(authResult.context.adminClient, email);
  if (error) {
    console.error("Could not check platform administrator access:", error);
    return { response: Response.json({ error: "Could not verify administrator access." }, { status: 500 }) };
  }
  if (!allowed) {
    return { response: Response.json({ error: "Administrator access is required." }, { status: 403 }) };
  }

  return { context: { ...authResult.context, email: normalizeEmail(email) } };
}

export async function GET(request: Request) {
  const authResult = await getAdminContext(request);
  if ("response" in authResult) return authResult.response;

  const { data: emails, error: listError } = await authResult.context.adminClient
    .from("manager_email_allowlist")
    .select("email, created_at")
    .order("email", { ascending: true });
  if (listError) {
    console.error("Could not read the manager email allowlist:", listError);
    return Response.json({ error: "Could not load manager accounts." }, { status: 500 });
  }

  const { data: admins, error: adminsError } = await authResult.context.adminClient
    .from("platform_admin_emails")
    .select("email");
  if (adminsError) {
    console.error("Could not read platform administrator emails:", adminsError);
    return Response.json({ error: "Could not load administrator status." }, { status: 500 });
  }
  const adminEmails = new Set((admins ?? []).map((admin) => normalizeEmail(admin.email)));

  return Response.json({
    emails: (emails ?? []).map((entry) => ({
      email: entry.email,
      createdAt: entry.created_at,
    })).filter((entry) => !adminEmails.has(normalizeEmail(entry.email))),
  });
}

export async function POST(request: Request) {
  const ipLimit = checkRateLimit("admin-manager-email-write", getClientIp(request), 30, 15 * 60 * 1000);
  if (!ipLimit.allowed) {
    return Response.json({ error: "Too many requests." }, { status: 429 });
  }

  const authResult = await getAdminContext(request);
  if ("response" in authResult) return authResult.response;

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
    return Response.json({ error: "Enter a valid email address." }, { status: 400 });
  }

  const email = normalizeEmail(emailValue);
  const { allowed: isAdminEmail, error: adminError } = await isPlatformAdmin(authResult.context.adminClient, email);
  if (adminError) {
    console.error("Could not check whether the email is a platform administrator:", adminError);
    return Response.json({ error: "Could not add that email." }, { status: 500 });
  }
  if (isAdminEmail) {
    return Response.json({ error: "Platform administrators are separate from manager accounts." }, { status: 409 });
  }

  const { error } = await authResult.context.adminClient
    .from("manager_email_allowlist")
    .insert({ email, added_by: authResult.context.user.id });
  if (error?.code === "23505") {
    return Response.json({ error: "That manager account is already recorded." }, { status: 409 });
  }
  if (error) {
    console.error("Could not add an authorized manager email:", error);
    return Response.json({ error: "Could not add that email." }, { status: 500 });
  }

  return Response.json({ added: true, email }, { status: 201 });
}

export async function DELETE(request: Request) {
  const ipLimit = checkRateLimit("admin-manager-email-write", getClientIp(request), 30, 15 * 60 * 1000);
  if (!ipLimit.allowed) {
    return Response.json({ error: "Too many requests." }, { status: 429 });
  }

  const authResult = await getAdminContext(request);
  if ("response" in authResult) return authResult.response;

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
    return Response.json({ error: "Enter a valid email address." }, { status: 400 });
  }

  const email = normalizeEmail(emailValue);
  const { allowed: isAdminEmail, error: adminError } = await isPlatformAdmin(authResult.context.adminClient, email);
  if (adminError) {
    console.error("Could not verify administrator status for the email being removed:", adminError);
    return Response.json({ error: "Could not remove that email." }, { status: 500 });
  }
  if (isAdminEmail) {
    return Response.json({ error: "Platform administrators are separate from manager accounts." }, { status: 409 });
  }

  const { userId, error: lookupError } = await findAuthUserIdByEmail(authResult.context.adminClient, email);
  if (lookupError) {
    console.error("Could not find the manager account before removing its access:", lookupError);
    return Response.json({ error: "Could not remove that email." }, { status: 500 });
  }
  if (userId) {
    const { error: revokeError } = await revokeActiveManagerSessions(
      authResult.context.adminClient,
      userId,
      authResult.context.user.id,
    );
    if (revokeError) {
      console.error("Could not revoke manager sessions before removing the email:", revokeError);
      return Response.json({ error: "Could not revoke the manager's active sessions." }, { status: 500 });
    }
  }

  const { data, error } = await authResult.context.adminClient
    .from("manager_email_allowlist")
    .delete()
    .eq("email", email)
    .select("email")
    .maybeSingle();
  if (error) {
    console.error("Could not remove an authorized manager email:", error);
    return Response.json({ error: "Could not remove that email. Any active sessions may already have been revoked." }, { status: 500 });
  }
  if (!data) return Response.json({ error: "That manager account is not recorded." }, { status: 404 });

  return Response.json({ removed: true, email });
}
