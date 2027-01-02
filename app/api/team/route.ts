import { getRequestAuthContext } from "@/lib/manager-auth-server";
import { findAccountantWorkspaceClients } from "@/lib/workspace-team-server";
import {
  buildWorkspaceQrDataUrl,
  getConnectedAccountantWorkspaceAccess,
  getOrCreatePermanentWorkspaceCode,
  isMissingColumnError,
} from "@/lib/workspace-access-server";
import { resolveTrustedOrigin } from "@/lib/security";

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

  let matchedClients: Awaited<ReturnType<typeof findAccountantWorkspaceClients>> = [];
  if (role === "accountant") {
    try {
      matchedClients = await findAccountantWorkspaceClients(
        adminClient,
        managerId,
        user.id,
        user.email,
        user.email_confirmed_at,
      );
    } catch (matchError: unknown) {
      return databaseErrorResponse(
        "match client conversations for",
        matchError as { code?: string; message: string },
      );
    }
  }

  let sharedClientConversationId = "";
  let useClientMessages = false;
  let messages: Array<{
    id: string;
    conversation_id: string;
    manager_id: string;
    client_id?: string | number;
    sender_id: string;
    sender_role: string;
    content: string;
    created_at: string;
    pinned_at?: string | null;
    reply_to_message_id?: string | null;
    forwarded_from_message_id?: string | null;
    manager_read_at?: string | null;
    client_read_at?: string | null;
  }> = [];

  if (role === "accountant" && matchedClients.length > 0) {
    useClientMessages = true;
    const matchedClientIds = matchedClients.map((client) => client.id);
    const { data: clientConversations, error: clientConvError } = await adminClient
      .from("conversations")
      .select("id, client_id")
      .eq("manager_id", managerId)
      .in("client_id", matchedClientIds)
      .order("updated_at", { ascending: false });
    if (clientConvError) return databaseErrorResponse("load client conversations for", clientConvError);

    sharedClientConversationId = clientConversations?.[0]?.id
      ? String(clientConversations[0].id)
      : sharedConversation.id;
    const conversationIds = (clientConversations ?? []).map((conv) => conv.id);
    if (conversationIds.length > 0) {
      let clientMsgRows: Array<Record<string, unknown>> | null = null;
      let clientMsgError: { code?: string; message: string } | null = null;
      const fullClientResult = await adminClient
        .from("client_messages")
        .select("id, conversation_id, client_id, sender_id, sender_role, body, content, created_at, manager_read_at, client_read_at, pinned_at, reply_to_message_id, forwarded_from_message_id")
        .in("conversation_id", conversationIds)
        .order("created_at", { ascending: false })
        .limit(200);
      clientMsgRows = fullClientResult.data as Array<Record<string, unknown>> | null;
      clientMsgError = fullClientResult.error;
      if (clientMsgError && isMissingColumnError(clientMsgError)) {
        const fallbackClientResult = await adminClient
          .from("client_messages")
          .select("id, conversation_id, client_id, sender_id, sender_role, body, content, created_at, manager_read_at, client_read_at")
          .in("conversation_id", conversationIds)
          .order("created_at", { ascending: false })
          .limit(200);
        clientMsgRows = fallbackClientResult.data as Array<Record<string, unknown>> | null;
        clientMsgError = fallbackClientResult.error;
      }
      if (clientMsgError) return databaseErrorResponse("load client messages for", clientMsgError);

      messages = ((clientMsgRows ?? []) as Array<{
        id: string;
        conversation_id: string;
        client_id: string | number;
        sender_id: string;
        sender_role: string;
        body: string | null;
        content: string | null;
        created_at: string;
        manager_read_at: string | null;
        client_read_at: string | null;
        pinned_at?: string | null;
        reply_to_message_id?: string | null;
        forwarded_from_message_id?: string | null;
      }>)
        .reverse()
        .map((row) => ({
          id: row.id,
          conversation_id: row.conversation_id,
          manager_id: managerId,
          client_id: row.client_id,
          sender_id: row.sender_id,
          sender_role: row.sender_role === "manager" ? "manager" : "accountant",
          content: row.body ?? row.content ?? "",
          created_at: row.created_at,
          pinned_at: row.pinned_at ?? null,
          reply_to_message_id: row.reply_to_message_id ?? null,
          forwarded_from_message_id: row.forwarded_from_message_id ?? null,
          manager_read_at: row.manager_read_at,
          client_read_at: row.client_read_at,
        }));
    }
  } else {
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
    messages = ((messageRows ?? []) as Array<{
      id: string;
      conversation_id: string;
      manager_id: string;
      sender_id: string;
      sender_role: string;
      content: string;
      created_at: string;
      pinned_at?: string | null;
    }>).reverse();
  }
  const readsByMessage = new Map<string, string[]>();
  const readIdsByMessage = new Map<string, string[]>();

  const messageIds = messages.map((message) => message.id);
  const { data: readRows, error: readError } = !useClientMessages && messageIds.length > 0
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
  const managerDisplayName = profileById.get(managerId)?.fullName || managerResult.data?.name || "Manager";
  const accountantDisplayName = profileById.get(user.id)?.fullName || matchedClients[0]?.name || "Accountant";

  if (useClientMessages) {
    for (const message of messages) {
      if (message.sender_role === "manager" && message.client_read_at) {
        readsByMessage.set(message.id, [accountantDisplayName]);
        readIdsByMessage.set(message.id, [user.id]);
      } else if (message.sender_role !== "manager" && message.manager_read_at) {
        readsByMessage.set(message.id, [managerDisplayName]);
        readIdsByMessage.set(message.id, [managerId]);
      }
    }
  } else {
    for (const read of readRows ?? []) {
      const userNames = readsByMessage.get(read.message_id) ?? [];
      userNames.push(profileById.get(read.user_id)?.fullName ?? "Workspace member");
      readsByMessage.set(read.message_id, userNames);
      const userIdsForMessage = readIdsByMessage.get(read.message_id) ?? [];
      userIdsForMessage.push(read.user_id);
      readIdsByMessage.set(read.message_id, userIdsForMessage);
    }
  }

  const normalizedAccess = "accessCode" in workspaceAccess
    ? workspaceAccess
    : {
      accessCode: workspaceAccess.code,
      qrCode: workspaceAccess.qrCode,
      publicWorkspaceId: workspaceAccess.publicWorkspaceId,
    };
  const workspaceJoinUrl = new URL("/accountant", resolveTrustedOrigin(request));
  workspaceJoinUrl.searchParams.set("join", "1");
  workspaceJoinUrl.searchParams.set("invite", normalizedAccess.accessCode);
  workspaceJoinUrl.searchParams.set("pairingWorkspaceId", managerId);
  const workspaceQrCode = await buildWorkspaceQrDataUrl(workspaceJoinUrl.toString());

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
        conversationId: useClientMessages ? sharedClientConversationId : sharedConversation.id,
        publicWorkspaceId: normalizedAccess.publicWorkspaceId,
        accessCode: normalizedAccess.accessCode,
        qrCode: workspaceQrCode,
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
        const isReadByReceiver = useClientMessages
          ? (message.sender_role === "manager" ? Boolean(message.client_read_at) : Boolean(message.manager_read_at))
          : messageReadIds.some((readUserId) => readUserId !== message.sender_id);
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
