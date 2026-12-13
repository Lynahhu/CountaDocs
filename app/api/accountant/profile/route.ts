import { getRequestAuthContext } from "@/lib/manager-auth-server";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function PATCH(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, user, role, roles } = authResult.context;
  const isDevManagerPreview = process.env.NODE_ENV === "development" && roles.includes("manager");
  if (role !== "accountant" && role !== "manager" && !isDevManagerPreview) {
    return Response.json({ error: "An authorized workspace account is required." }, { status: 403 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  if (!isRecord(payload)) {
    return Response.json({ error: "Invalid profile details." }, { status: 400 });
  }

  const fullName = typeof payload.fullName === "string" ? payload.fullName.trim().slice(0, 120) : "";
  const recoveryPhone = typeof payload.recoveryPhone === "string" ? payload.recoveryPhone.trim().slice(0, 40) : "";

  if (!fullName) {
    return Response.json({ error: "Enter a valid full name." }, { status: 400 });
  }

  const { error: profileError } = await adminClient
    .from("profiles")
    .update({ full_name: fullName })
    .eq("id", user.id);
  if (profileError) {
    console.error("Could not update profile full_name:", profileError);
    return Response.json({ error: "Could not save your profile name." }, { status: 500 });
  }

  const nextMetadata = {
    ...(user.user_metadata ?? {}),
    full_name: fullName,
    recovery_phone: recoveryPhone,
  };
  const { error: authUpdateError } = await adminClient.auth.admin.updateUserById(user.id, {
    user_metadata: nextMetadata,
  });
  if (authUpdateError) {
    console.error("Could not update user metadata:", authUpdateError);
    return Response.json({ error: "Could not save your profile details." }, { status: 500 });
  }

  return Response.json({
    data: { fullName, recoveryPhone },
  }, { headers: { "Cache-Control": "no-store" } });
}
