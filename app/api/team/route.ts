import { getRequestAuthContext } from "@/lib/manager-auth-server";
import {
  getConnectedAccountantWorkspaceAccess,
  getOrCreatePermanentWorkspaceCode,
  isMissingColumnError,
} from "@/lib/workspace-access-server";

function databaseErrorResponse(operation: string, error: { code?: string; message: string }) {
  console.error(`Could not ${operation} accountant workspace data:`, error);
  return Response.json(
    { error: `Could not ${operation} accountant workspace data${error.code ? ` (${error.code})` : ""}.` },
    { status: 500 },
  );
}

export async function GET(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, user, role, workspaceManagerId } = authResult.context;
  if (role !== "manager" && role !== "accountant") {
    return Response.json({ error: "An authorized workspace account is required." }, { status: 403 });
  }
  if (!workspaceManagerId) {
    return Response.json({
      data: { joined: false, role, currentUserId: user.id },
    }, { headers: { "Cache-Control": "no-store" } });
  }

  const managerId = workspaceManagerId;
  const { data: subscription, error: subscriptionError } = await adminClient
    .from("workspace_subscriptions")
    .select("plan")
    .eq("manager_id", managerId)
    .eq("is_active", true)
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (subscriptionError) return databaseErrorResponse("verify team access for", subscriptionError);
  if (subscription?.plan !== "pro") {
    return Response.json(
      { error: "This manager subscription does not include team access. Upgrade to Pro to continue." },
      { status: 402 },
    );
  }

  const [
    managerResult,
    memberResult,
    conversationResult,
    fileResult,
    invitationResult,
    workspaceAccess,
  ] = await Promise.all([
    adminClient
      .from("managers")
      .select("name")
      .eq("user_id", managerId)
      .maybeSingle(),
    adminClient
      .from("workspace_members")
      .select("user_id, role, joined_at")
      .eq("manager_id", managerId)
      .order("joined_at", { ascending: true })
      .limit(100),
    adminClient
      .from("workspace_conversations")
      .select("id")
      .eq("manager_id", managerId)
      .maybeSingle(),
    adminClient
      .from("workspace_files")
      .select("id, uploaded_by, file_name, mime_type, size_bytes, created_at")
      .eq("manager_id", managerId)
      .order("created_at", { ascending: false })
      .limit(100),
    role === "manager"
      ? adminClient
        .from("manager_accountant_invitations")
        .select("id, invitee_email, access_code, qr_code, expires_at, max_uses, uses_count, revoked_at, created_at")
        .eq("manager_id", managerId)
        .order("created_at", { ascending: false })
        .limit(25)
      : Promise.resolve({ data: [], error: null }),
    role === "accountant"
      ? getConnectedAccountantWorkspaceAccess(adminClient, managerId, user.id, user.email)
      : getOrCreatePermanentWorkspaceCode(adminClient, managerId),
  ]);
  const resolvedInvitationResult = invitationResult.error && isMissingColumnError(invitationResult.error)
    ? await adminClient
      .from("manager_accountant_invitations")
      .select("id, invitee_email, expires_at, max_uses, uses_count, revoked_at, created_at")
      .eq("manager_id", managerId)
      .order("created_at", { ascending: false })
      .limit(25)
    : invitationResult;
  if (managerResult.error) return databaseErrorResponse("load manager details for", managerResult.error);
  if (memberResult.error) return databaseErrorResponse("load accountant memberships for", memberResult.error);
  if (conversationResult.error) return databaseErrorResponse("load the shared conversation for", conversationResult.error);
  if (fileResult.error) return databaseErrorResponse("load shared documents for", fileResult.error);
  if (resolvedInvitationResult.error) return databaseErrorResponse("load invitations for", resolvedInvitationResult.error);
  if (!conversationResult.data) {
    return Response.json({ error: "The shared workspace conversation is unavailable. Apply the latest database migration." }, { status: 503 });
  }

  const { data: messageRows, error: messageError } = await adminClient
    .from("workspace_messages")
    .select("id, sender_id, sender_role, content, created_at")
    .eq("manager_id", managerId)
    .order("created_at", { ascending: false })
    .limit(200);
  if (messageError) return databaseErrorResponse("load shared messages for", messageError);

  const messages = (messageRows ?? []).reverse();
  const messageIds = messages.map((message) => message.id);
  const { data: readRows, error: readError } = messageIds.length > 0
    ? await adminClient
      .from("workspace_message_reads")
      .select("message_id, user_id, read_at")
      .in("message_id", messageIds)
    : { data: [], error: null };
  if (readError) return databaseErrorResponse("load message read status for", readError);

  const userIds = new Set<string>([
    user.id,
    ...memberResult.data.map((member) => member.user_id),
    ...messages.map((message) => message.sender_id),
    ...(readRows ?? []).map((read) => read.user_id),
  ]);
  const { data: profiles, error: profilesError } = userIds.size > 0
    ? await adminClient
      .from("profiles")
      .select("id, full_name, role")
      .in("id", Array.from(userIds))
    : { data: [], error: null };
  if (profilesError) return databaseErrorResponse("load workspace member profiles for", profilesError);

  const profileById = new Map((profiles ?? []).map((profile) => [
    profile.id,
    { fullName: profile.full_name || "Workspace member", role: profile.role },
  ]));
  const readsByMessage = new Map<string, string[]>();
  const readIdsByMessage = new Map<string, string[]>();
  for (const read of readRows ?? []) {
    const userNames = readsByMessage.get(read.message_id) ?? [];
    userNames.push(profileById.get(read.user_id)?.fullName ?? "Workspace member");
    readsByMessage.set(read.message_id, userNames);
    const userIdsForMessage = readIdsByMessage.get(read.message_id) ?? [];
    userIdsForMessage.push(read.user_id);
    readIdsByMessage.set(read.message_id, userIdsForMessage);
  }

  const normalizedAccess = "accessCode" in workspaceAccess
    ? workspaceAccess
    : {
      accessCode: workspaceAccess.code,
      qrCode: workspaceAccess.qrCode,
      publicWorkspaceId: workspaceAccess.publicWorkspaceId,
    };

  return Response.json({
    data: {
      joined: true,
      role,
      currentUserId: user.id,
      userProfile: {
        fullName: profileById.get(user.id)?.fullName || (typeof user.user_metadata?.full_name === "string" ? user.user_metadata.full_name : user.email?.split("@")[0] || "Accountant"),
        email: user.email ?? "",
        recoveryPhone: typeof user.user_metadata?.recovery_phone === "string" ? user.user_metadata.recovery_phone : "",
      },
      workspace: {
        id: managerId,
        name: managerResult.data?.name || "Accounting workspace",
        conversationId: conversationResult.data.id,
        publicWorkspaceId: normalizedAccess.publicWorkspaceId,
        accessCode: normalizedAccess.accessCode,
        qrCode: normalizedAccess.qrCode,
      },
      members: [
        {
          userId: managerId,
          name: profileById.get(managerId)?.fullName || managerResult.data?.name || "Workspace manager",
          role: "manager",
        },
        ...(memberResult.data ?? []).map((member) => ({
          userId: member.user_id,
          name: profileById.get(member.user_id)?.fullName ?? "Accountant",
          role: member.role,
          joinedAt: member.joined_at,
        })),
      ],
      messages: messages.map((message) => ({
        ...message,
        sender_name: profileById.get(message.sender_id)?.fullName ?? "Workspace member",
        read_by: readsByMessage.get(message.id) ?? [],
        read_by_ids: readIdsByMessage.get(message.id) ?? [],
      })),
      files: fileResult.data ?? [],
      invitations: resolvedInvitationResult.data ?? [],
    },
  }, { headers: { "Cache-Control": "no-store" } });
}
