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
      ? getConnectedAccountantWorkspaceAccess(adminClient, managerId)
      : getOrCreatePermanentWorkspaceCode(adminClient, managerId),
  ]);
  let invitations = invitationResult.data ?? [];
  let invitationError = invitationResult.error;
  if (invitationError && isMissingColumnError(invitationError)) {
    const legacyInvitationResult = await adminClient
      .from("manager_accountant_invitations")
      .select("id, expires_at, max_uses, uses_count, revoked_at, created_at")
      .eq("manager_id", managerId)
      .order("created_at", { ascending: false })
      .limit(25);
    invitationError = legacyInvitationResult.error;
    invitations = (legacyInvitationResult.data ?? []).map((invitation) => ({
      ...invitation,
      invitee_email: null,
      access_code: null,
      qr_code: null,
    }));
  }
  if (managerResult.error) return databaseErrorResponse("load manager details for", managerResult.error);
  if (memberResult.error) return databaseErrorResponse("load accountant memberships for", memberResult.error);
  if (conversationResult.error) return databaseErrorResponse("load the shared conversation for", conversationResult.error);
  if (fileResult.error) return databaseErrorResponse("load shared documents for", fileResult.error);
  if (invitationError) return databaseErrorResponse("load invitations for", invitationError);

  let sharedConversation = conversationResult.data;
  if (!sharedConversation) {
    const { data: ensuredConversation, error: ensureConversationError } = await adminClient
      .from("workspace_conversations")
      .upsert({ manager_id: managerId }, { onConflict: "manager_id" })
      .select("id")
      .single();
    if (ensureConversationError || !ensuredConversation) {
      return databaseErrorResponse("create the shared conversation for", ensureConversationError ?? { message: "No conversation returned." });
    }
    sharedConversation = ensuredConversation;
  }

  let messageRows: Array<Record<string, unknown>> | null = null;
  let messageError: { code?: string; message: string } | null = null;
  const fullMessageResult = await adminClient
    .from("workspace_messages")
    .select("id, conversation_id, manager_id, sender_id, sender_role, content, created_at, pinned_at")
    .eq("conversation_id", sharedConversation.id)
    .order("created_at", { ascending: false })
    .limit(200);
  messageRows = fullMessageResult.data as Array<Record<string, unknown>> | null;
  messageError = fullMessageResult.error;
  if (
    messageError
    && (
      messageError.code === "42703"
      || (/pinned_at/i.test(messageError.message) && /column|schema cache|does not exist/i.test(messageError.message))
    )
  ) {
    const fallback = await adminClient
      .from("workspace_messages")
      .select("id, conversation_id, manager_id, sender_id, sender_role, content, created_at")
      .eq("conversation_id", sharedConversation.id)
      .order("created_at", { ascending: false })
      .limit(200);
    messageRows = fallback.data as Array<Record<string, unknown>> | null;
    messageError = fallback.error;
  }
  if (messageError) return databaseErrorResponse("load shared messages for", messageError);
  const messages = ((messageRows ?? []) as Array<{
    id: string;
    conversation_id: string;
    manager_id: string;
    sender_id: string;
    sender_role: string;
    content: string;
    created_at: string;
    pinned_at?: string | null;
  }>).reverse();
  const readsByMessage = new Map<string, string[]>();
  const readIdsByMessage = new Map<string, string[]>();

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
    managerId,
    ...memberResult.data.map((member) => member.user_id),
    ...messages.map((message) => message.sender_id),
    ...(readRows ?? []).map((read) => read.user_id),
  ]);
  const { data: profiles, error: profilesError } = userIds.size > 0
    ? await adminClient
      .from("profiles")
      .select("id, full_name, role, email")
      .in("id", Array.from(userIds))
    : { data: [], error: null };
  if (profilesError) return databaseErrorResponse("load workspace member profiles for", profilesError);

  const profileById = new Map((profiles ?? []).map((profile) => [
    profile.id,
    { fullName: profile.full_name || "Workspace member", role: profile.role, email: profile.email },
  ]));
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
        conversationId: sharedConversation.id,
        publicWorkspaceId: normalizedAccess.publicWorkspaceId,
        accessCode: normalizedAccess.accessCode,
        qrCode: normalizedAccess.qrCode,
      },
      members: [
        {
          userId: managerId,
          name: profileById.get(managerId)?.fullName || managerResult.data?.name || "Workspace manager",
          role: "manager",
          email: profileById.get(managerId)?.email ?? "",
        },
        ...(memberResult.data ?? []).map((member) => ({
          userId: member.user_id,
          name: profileById.get(member.user_id)?.fullName ?? "Accountant",
          role: member.role,
          email: profileById.get(member.user_id)?.email ?? "",
          joinedAt: member.joined_at,
        })),
      ],
      messages: messages.map((message) => {
        const baseName = profileById.get(message.sender_id)?.fullName
          || (message.sender_role === "manager" ? (managerResult.data?.name || "Manager") : "Accountant");
        const senderName = message.sender_id === managerId && message.sender_role === "accountant"
          ? `${baseName} (Accountant)`
          : baseName;
        const messageReadBy = readsByMessage.get(message.id) ?? [];
        const messageReadIds = readIdsByMessage.get(message.id) ?? [];
        const isReadByReceiver = messageReadIds.some((userId) => userId !== message.sender_id);
        return {
          ...message,
          sender_name: senderName,
          read_by: messageReadBy,
          read_by_ids: messageReadIds,
          is_read: isReadByReceiver,
        };
      }),
      files: fileResult.data ?? [],
      invitations,
    },
  }, { headers: { "Cache-Control": "no-store" } });
}
