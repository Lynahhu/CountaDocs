import { after } from "next/server";
import { checkRateLimit } from "@/lib/rate-limit";
import { getWorkspaceTeamContext } from "@/lib/workspace-team-server";
import { sendWorkspacePushNotifications } from "@/lib/workspace-push";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function databaseErrorResponse(operation: string, error: { code?: string; message: string }) {
  console.error(`Could not ${operation} shared workspace messages:`, error);
  return Response.json(
    { error: `Could not ${operation} shared workspace messages${error.code ? ` (${error.code})` : ""}.` },
    { status: 500 },
  );
}

export async function POST(request: Request) {
  const authResult = await getWorkspaceTeamContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, managerId, user, role } = authResult.context;
  const rate = checkRateLimit("workspace-message-send", user.id, 60, 60 * 60 * 1000);
  if (!rate.allowed) {
    return Response.json(
      { error: "Too many messages sent. Please slow down." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  const content = isRecord(payload) && typeof payload.content === "string" ? payload.content.trim() : "";
  if (!content || content.length > 4000) {
    return Response.json({ error: "Message must contain between 1 and 4,000 characters." }, { status: 400 });
  }

  const baseName = typeof user.user_metadata?.full_name === "string" && user.user_metadata.full_name.trim()
    ? user.user_metadata.full_name.trim()
    : user.email?.split("@")[0] || "Workspace member";
  const senderName = user.id === managerId && role === "accountant"
    ? `${baseName} (Accountant)`
    : baseName;

  const { data: existingConversation, error: conversationError } = await adminClient
    .from("workspace_conversations")
    .select("id")
    .eq("manager_id", managerId)
    .maybeSingle();
  if (conversationError) return databaseErrorResponse("load", conversationError);
  let conversation = existingConversation;
  if (!conversation) {
    const { data: createdConversation, error: createConversationError } = await adminClient
      .from("workspace_conversations")
      .upsert({ manager_id: managerId }, { onConflict: "manager_id" })
      .select("id")
      .single();
    if (createConversationError || !createdConversation) {
      return databaseErrorResponse("create", createConversationError ?? { message: "The shared conversation is unavailable." });
    }
    conversation = createdConversation;
  }

  const { data: insertedMessage, error } = await adminClient
    .from("workspace_messages")
    .insert({
      conversation_id: conversation.id,
      manager_id: managerId,
      sender_id: user.id,
      sender_role: role,
      content,
    })
    .select("id, conversation_id, manager_id, sender_id, sender_role, content, created_at")
    .single();
  if (error) return databaseErrorResponse("send", error);
  if (!insertedMessage) return Response.json({ error: "The database did not confirm the message." }, { status: 502 });

  let data = insertedMessage;
  if (data.sender_role !== role) {
    const { data: roleFixed } = await adminClient
      .from("workspace_messages")
      .update({ sender_role: role })
      .eq("id", data.id)
      .eq("manager_id", managerId)
      .select("id, conversation_id, manager_id, sender_id, sender_role, content, created_at")
      .maybeSingle();
    if (roleFixed) data = roleFixed;
  }

  after(async () => {
    const { data: notifications, error: notificationError } = await adminClient
      .from("workspace_notifications")
      .select("id, recipient_id, title, message, related_message_id, related_file_id")
      .eq("manager_id", managerId)
      .eq("related_message_id", data.id);
    if (notificationError) {
      console.error("Could not load recipients for workspace message push notifications:", notificationError);
      return;
    }
    try {
      await sendWorkspacePushNotifications(adminClient, managerId, notifications ?? []);
    } catch (pushError: unknown) {
      console.error("Could not send workspace message push notifications:", pushError);
    }
  });

  return Response.json({
    data: {
      ...data,
      sender_name: senderName,
      read_by: [senderName],
      read_by_ids: [user.id],
    },
  }, { status: 201, headers: { "Cache-Control": "no-store" } });
}

export async function PUT(request: Request) {
  const authResult = await getWorkspaceTeamContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, managerId, user } = authResult.context;
  const rate = checkRateLimit("workspace-message-edit", user.id, 30, 60 * 60 * 1000);
  if (!rate.allowed) {
    return Response.json(
      { error: "Too many message edits. Please slow down." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  const messageId = isRecord(payload) && typeof payload.messageId === "string" ? payload.messageId : "";
  const content = isRecord(payload) && typeof payload.content === "string" ? payload.content.trim() : "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(messageId)) {
    return Response.json({ error: "A valid message ID is required." }, { status: 400 });
  }
  if (!content || content.length > 4000) {
    return Response.json({ error: "Message must contain between 1 and 4,000 characters." }, { status: 400 });
  }

  const { data, error } = await adminClient
    .from("workspace_messages")
    .update({ content })
    .eq("id", messageId)
    .eq("manager_id", managerId)
    .eq("sender_id", user.id)
    .select("id, content")
    .maybeSingle();
  if (error) return databaseErrorResponse("update", error);
  if (!data) return Response.json({ error: "That message is unavailable or you cannot edit it." }, { status: 404 });

  return Response.json({ data }, { headers: { "Cache-Control": "no-store" } });
}

export async function PATCH(request: Request) {
  const authResult = await getWorkspaceTeamContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, managerId, user } = authResult.context;
  let payload: unknown = {};
  try {
    payload = await request.json();
  } catch {
    payload = {};
  }
  if (isRecord(payload) && payload.action === "toggle-pin" && typeof payload.messageId === "string" && typeof payload.pinned === "boolean") {
    const rpcResult = await adminClient.rpc("toggle_workspace_message_pin", {
      p_message_id: payload.messageId,
      p_pinned: payload.pinned,
      p_replace_oldest: payload.replaceOldest === true,
    });
    if (!rpcResult.error) {
      return Response.json({ data: { pinned_at: rpcResult.data } }, { headers: { "Cache-Control": "no-store" } });
    }
    if (/PIN_LIMIT_REACHED/.test(rpcResult.error.message)) {
        return Response.json({ error: "PIN_LIMIT_REACHED", code: "PIN_LIMIT_REACHED" }, { status: 409 });
    }
    if (rpcResult.error.code !== "PGRST202") {
      return databaseErrorResponse("pin", rpcResult.error);
    }

    const messageResult = await adminClient
      .from("workspace_messages")
      .select("id, pinned_at")
      .eq("id", payload.messageId)
      .eq("manager_id", managerId)
      .maybeSingle();
    if (messageResult.error) return databaseErrorResponse("verify pin", messageResult.error);
    if (!messageResult.data) return Response.json({ error: "That message is unavailable." }, { status: 404 });

    if (!payload.pinned) {
      const { data, error } = await adminClient
        .from("workspace_messages")
        .update({ pinned_at: null })
        .eq("id", payload.messageId)
        .eq("manager_id", managerId)
        .select("pinned_at")
        .maybeSingle();
      if (error) return databaseErrorResponse("unpin", error);
      return Response.json({ data: { pinned_at: data?.pinned_at ?? null } }, { headers: { "Cache-Control": "no-store" } });
    }

    const pinnedResult = await adminClient
      .from("workspace_messages")
      .select("id")
      .eq("manager_id", managerId)
      .not("pinned_at", "is", null)
      .limit(4);
    if (pinnedResult.error) return databaseErrorResponse("count pins", pinnedResult.error);
    const alreadyPinned = messageResult.data.pinned_at != null;
    if ((pinnedResult.data?.length ?? 0) >= 3 && !alreadyPinned && payload.replaceOldest !== true) {
      return Response.json({ error: "PIN_LIMIT_REACHED", code: "PIN_LIMIT_REACHED" }, { status: 409 });
    }
    if ((pinnedResult.data?.length ?? 0) >= 3 && !alreadyPinned && payload.replaceOldest === true) {
      const oldestResult = await adminClient
        .from("workspace_messages")
        .select("id")
        .eq("manager_id", managerId)
        .not("pinned_at", "is", null)
        .order("pinned_at", { ascending: true })
        .limit(1)
        .maybeSingle();
      if (oldestResult.error) return databaseErrorResponse("find oldest pin", oldestResult.error);
      if (oldestResult.data) {
        const { error } = await adminClient
          .from("workspace_messages")
          .update({ pinned_at: null })
          .eq("id", oldestResult.data.id)
          .eq("manager_id", managerId);
        if (error) return databaseErrorResponse("replace oldest pin", error);
      }
    }
    const pinnedAt = new Date().toISOString();
    const { data, error } = await adminClient
      .from("workspace_messages")
      .update({ pinned_at: pinnedAt })
      .eq("id", payload.messageId)
      .eq("manager_id", managerId)
      .select("pinned_at")
      .maybeSingle();
    if (error) return databaseErrorResponse("pin", error);
    return Response.json({ data: { pinned_at: data?.pinned_at ?? pinnedAt } }, { headers: { "Cache-Control": "no-store" } });
  }
  let totalReadCount = 0;

  const { data: messages, error: messagesError } = await adminClient
    .from("workspace_messages")
    .select("id")
    .eq("manager_id", managerId)
    .neq("sender_id", user.id)
    .limit(500);
  if (messagesError) return databaseErrorResponse("load unread", messagesError);
  if (messages?.length) {
    const readRows = messages.map((message) => ({ message_id: message.id, user_id: user.id }));
    const { data, error } = await adminClient
      .from("workspace_message_reads")
      .upsert(readRows, { onConflict: "message_id,user_id", ignoreDuplicates: true })
      .select("message_id");
    if (error) return databaseErrorResponse("mark", error);
    totalReadCount += data?.length ?? 0;
  }

  return Response.json({ data: { readCount: totalReadCount } });
}

export async function DELETE(request: Request) {
  const authResult = await getWorkspaceTeamContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, managerId, user } = authResult.context;
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  const messageId = isRecord(payload) && typeof payload.messageId === "string" ? payload.messageId : "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(messageId)) {
    return Response.json({ error: "A valid message ID is required." }, { status: 400 });
  }

  const { data, error } = await adminClient
    .from("workspace_messages")
    .delete()
    .eq("id", messageId)
    .eq("manager_id", managerId)
    .eq("sender_id", user.id)
    .select("id")
    .maybeSingle();
  if (error) return databaseErrorResponse("delete", error);
  if (!data) return Response.json({ error: "That message is unavailable or you cannot delete it." }, { status: 404 });

  return Response.json({ data }, { headers: { "Cache-Control": "no-store" } });
}
