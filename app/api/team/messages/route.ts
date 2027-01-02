import { after } from "next/server";
import { checkRateLimit } from "@/lib/rate-limit";
import {
  ensureClientConversationId,
  findAccountantWorkspaceClients,
  getWorkspaceTeamContext,
} from "@/lib/workspace-team-server";
import { isMissingColumnError } from "@/lib/workspace-access-server";
import { formatMessagePushCopy } from "@/lib/workspace-push";
import { sendWorkspaceNotificationPushes } from "@/lib/workspace-notification-delivery";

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

  if (role === "accountant") {
    let matchedClients: Awaited<ReturnType<typeof findAccountantWorkspaceClients>> = [];
    try {
      matchedClients = await findAccountantWorkspaceClients(
        adminClient,
        managerId,
        user.id,
        user.email,
        user.email_confirmed_at,
      );
    } catch (matchError: unknown) {
      return databaseErrorResponse("match client conversation", matchError as { code?: string; message: string });
    }

    if (matchedClients.length > 0) {
      const requestedClientId = isRecord(payload) && (typeof payload.clientId === "string" || typeof payload.clientId === "number")
        ? String(payload.clientId)
        : "";
      let targetClient = matchedClients.find((client) => String(client.id) === requestedClientId);
      if (!targetClient) {
        const matchedClientIds = matchedClients.map((client) => client.id);
        const { data: recentConversation } = await adminClient
          .from("conversations")
          .select("client_id")
          .eq("manager_id", managerId)
          .in("client_id", matchedClientIds)
          .order("updated_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        targetClient = matchedClients.find((client) => String(client.id) === String(recentConversation?.client_id))
          ?? matchedClients[0];
      }

      let conversationId = "";
      try {
        conversationId = await ensureClientConversationId(adminClient, managerId, targetClient.id);
      } catch (convError: unknown) {
        return databaseErrorResponse("ensure client conversation", convError as { code?: string; message: string });
      }

      const replyToMessageId = isRecord(payload) && typeof payload.replyToMessageId === "string"
        && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.replyToMessageId)
        ? payload.replyToMessageId
        : undefined;
      const forwardedFromMessageId = isRecord(payload) && typeof payload.forwardedFromMessageId === "string"
        && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.forwardedFromMessageId)
        ? payload.forwardedFromMessageId
        : undefined;

      const clientInsert: Record<string, unknown> = {
        conversation_id: conversationId,
        client_id: targetClient.id,
        sender_id: user.id,
        sender_role: "client",
        sender_type: "client",
        body: content,
        content,
        ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
        ...(forwardedFromMessageId ? { forwarded_from_message_id: forwardedFromMessageId } : {}),
      };

      let insertClientResult = await adminClient
        .from("client_messages")
        .insert(clientInsert)
        .select("id, conversation_id, client_id, sender_id, sender_role, body, content, created_at, pinned_at, reply_to_message_id, forwarded_from_message_id")
        .single();
      if (insertClientResult.error && isMissingColumnError(insertClientResult.error)) {
        insertClientResult = await adminClient
          .from("client_messages")
          .insert({
            conversation_id: conversationId,
            client_id: targetClient.id,
            sender_id: user.id,
            sender_role: "client",
            sender_type: "client",
            body: content,
            content,
          })
          .select("id, conversation_id, client_id, sender_id, sender_role, body, content, created_at")
          .single() as typeof insertClientResult;
      }
      if (insertClientResult.error) return databaseErrorResponse("send", insertClientResult.error);
      const insertedClientMessage = insertClientResult.data;
      if (!insertedClientMessage) {
        return Response.json({ error: "The database did not confirm the message." }, { status: 502 });
      }

      after(async () => {
        try {
          const pushCopy = formatMessagePushCopy(senderName, content, targetClient.document_set);
          await sendWorkspaceNotificationPushes(adminClient, managerId, [{
            id: `${insertedClientMessage.id}:${managerId}`,
            recipient_id: managerId,
            sender_id: user.id,
            type: "message",
            title: pushCopy.title,
            message: pushCopy.body,
            related_message_id: insertedClientMessage.id,
            target_url: `/?view=messages&clientId=${encodeURIComponent(String(targetClient.id))}`,
            persistDeliveryStatus: false,
          }]);
        } catch (pushError: unknown) {
          console.error("Could not send manager push notification for accountant message:", pushError);
        }
      });

      return Response.json({
        data: {
          id: insertedClientMessage.id,
          conversation_id: insertedClientMessage.conversation_id,
          manager_id: managerId,
          client_id: insertedClientMessage.client_id,
          sender_id: insertedClientMessage.sender_id,
          sender_role: "accountant",
          content: insertedClientMessage.body ?? insertedClientMessage.content ?? content,
          created_at: insertedClientMessage.created_at,
          pinned_at: insertedClientMessage.pinned_at ?? null,
          reply_to_message_id: insertedClientMessage.reply_to_message_id ?? null,
          forwarded_from_message_id: insertedClientMessage.forwarded_from_message_id ?? null,
          sender_name: senderName,
          read_by: [],
          read_by_ids: [],
          is_read: false,
        },
      }, { status: 201, headers: { "Cache-Control": "no-store" } });
    }
  }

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
    try {
      const pushCopy = formatMessagePushCopy(senderName, data.content);
      const recipientIds = role === "manager"
        ? await (async () => {
          const { data: members, error: membersError } = await adminClient
            .from("workspace_members")
            .select("user_id")
            .eq("manager_id", managerId)
            .neq("user_id", user.id)
            .limit(100);
          if (membersError) throw membersError;
          return (members ?? []).map((member) => member.user_id);
        })()
        : [managerId];
      const targetUrl = role === "manager"
        ? `/accountant?workspaceId=${encodeURIComponent(managerId)}&view=messages`
        : "/?view=manage-accountants";
      await sendWorkspaceNotificationPushes(adminClient, managerId, recipientIds.map((recipientId) => ({
        id: `${data.id}:${recipientId}`,
        recipient_id: recipientId,
        sender_id: user.id,
        type: "message",
        title: pushCopy.title,
        message: pushCopy.body,
        related_message_id: data.id,
        target_url: targetUrl,
        persistDeliveryStatus: false,
      })));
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

  const { adminClient, managerId, user, role } = authResult.context;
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

  if (role === "accountant") {
    let matchedClients: Awaited<ReturnType<typeof findAccountantWorkspaceClients>> = [];
    try {
      matchedClients = await findAccountantWorkspaceClients(
        adminClient,
        managerId,
        user.id,
        user.email,
        user.email_confirmed_at,
      );
    } catch (matchError: unknown) {
      return databaseErrorResponse("match client conversation", matchError as { code?: string; message: string });
    }
    if (matchedClients.length > 0) {
      const matchedClientIds = matchedClients.map((client) => client.id);
      const { data: updatedClientMsg, error: clientUpdateError } = await adminClient
        .from("client_messages")
        .update({ body: content, content })
        .eq("id", messageId)
        .in("client_id", matchedClientIds)
        .eq("sender_id", user.id)
        .neq("sender_role", "manager")
        .select("id, body, content")
        .maybeSingle();
      if (clientUpdateError) return databaseErrorResponse("update", clientUpdateError);
      if (updatedClientMsg) {
        return Response.json({
          data: { id: updatedClientMsg.id, content: updatedClientMsg.body ?? updatedClientMsg.content ?? content },
        }, { headers: { "Cache-Control": "no-store" } });
      }
      return Response.json({ error: "That message is unavailable or you cannot edit it." }, { status: 404 });
    }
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

  const { adminClient, managerId, user, role } = authResult.context;
  let payload: unknown = {};
  try {
    payload = await request.json();
  } catch {
    payload = {};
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
      return databaseErrorResponse("load Accountant chat access", matchError as { code?: string; message: string });
    }
  }

  if (isRecord(payload) && payload.action === "toggle-pin" && typeof payload.messageId === "string" && typeof payload.pinned === "boolean") {
    if (role === "accountant" && matchedClients.length > 0) {
      const matchedClientIds = matchedClients.map((client) => client.id);
      const { data: msgRow, error: msgError } = await adminClient
        .from("client_messages")
        .select("id, conversation_id, pinned_at")
        .eq("id", payload.messageId)
        .in("client_id", matchedClientIds)
        .maybeSingle();
      if (msgError) return databaseErrorResponse("verify pin", msgError);
      if (!msgRow) return Response.json({ error: "That message is unavailable." }, { status: 404 });

      if (!payload.pinned) {
        const { data, error } = await adminClient
          .from("client_messages")
          .update({ pinned_at: null })
          .eq("id", msgRow.id)
          .eq("conversation_id", msgRow.conversation_id)
          .select("pinned_at")
          .maybeSingle();
        if (error) return databaseErrorResponse("unpin", error);
        return Response.json({ data: { pinned_at: data?.pinned_at ?? null, replaced_message_id: null } }, { headers: { "Cache-Control": "no-store" } });
      }

      if (msgRow.pinned_at) {
        return Response.json({ data: { pinned_at: msgRow.pinned_at, replaced_message_id: null } }, { headers: { "Cache-Control": "no-store" } });
      }

      const { data: existingPins, error: pinsErr } = await adminClient
        .from("client_messages")
        .select("id, pinned_at")
        .eq("conversation_id", msgRow.conversation_id)
        .not("pinned_at", "is", null)
        .order("pinned_at", { ascending: true })
        .limit(4);
      if (pinsErr) return databaseErrorResponse("count pins", pinsErr);

      let replacedMessageId: string | null = null;
      if ((existingPins?.length ?? 0) >= 3) {
        if (payload.replaceOldest !== true) {
          return Response.json({ error: "PIN_LIMIT_REACHED", code: "PIN_LIMIT_REACHED" }, { status: 409 });
        }
        const oldest = existingPins![0];
        if (oldest) {
          const { error: clearErr } = await adminClient
            .from("client_messages")
            .update({ pinned_at: null })
            .eq("id", oldest.id)
            .eq("conversation_id", msgRow.conversation_id);
          if (clearErr) return databaseErrorResponse("replace oldest pin", clearErr);
          replacedMessageId = oldest.id;
        }
      }

      const pinnedAt = new Date().toISOString();
      const { data, error } = await adminClient
        .from("client_messages")
        .update({ pinned_at: pinnedAt })
        .eq("id", msgRow.id)
        .eq("conversation_id", msgRow.conversation_id)
        .select("pinned_at")
        .maybeSingle();
      if (error) return databaseErrorResponse("pin", error);
      return Response.json({ data: { pinned_at: data?.pinned_at ?? pinnedAt, replaced_message_id: replacedMessageId } }, { headers: { "Cache-Control": "no-store" } });
    }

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

  if (role === "accountant" && matchedClients.length > 0) {
    const matchedClientIds = matchedClients.map((client) => client.id);
    const { data: updatedClientReads, error: clientReadError } = await adminClient
      .from("client_messages")
      .update({ client_read_at: new Date().toISOString() })
      .in("client_id", matchedClientIds)
      .eq("sender_role", "manager")
      .is("client_read_at", null)
      .select("id");
    if (clientReadError) return databaseErrorResponse("mark", clientReadError);
    totalReadCount += updatedClientReads?.length ?? 0;
  } else {
    const { data: messages, error: messagesError } = await adminClient
      .from("workspace_messages")
      .select("id")
      .eq("manager_id", managerId)
      .or(`sender_id.neq.${user.id},sender_role.neq.${role}`)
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
  }

  return Response.json({ data: { readCount: totalReadCount } });
}

export async function DELETE(request: Request) {
  const authResult = await getWorkspaceTeamContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, managerId, user, role } = authResult.context;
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

  if (role === "accountant") {
    let matchedClients: Awaited<ReturnType<typeof findAccountantWorkspaceClients>> = [];
    try {
      matchedClients = await findAccountantWorkspaceClients(
        adminClient,
        managerId,
        user.id,
        user.email,
        user.email_confirmed_at,
      );
    } catch (matchError: unknown) {
      return databaseErrorResponse("load Accountant chat access", matchError as { code?: string; message: string });
    }
    if (matchedClients.length > 0) {
      const matchedClientIds = matchedClients.map((client) => client.id);
      const { data: deletedClientMsg, error: clientDeleteErr } = await adminClient
        .from("client_messages")
        .delete()
        .eq("id", messageId)
        .in("client_id", matchedClientIds)
        .eq("sender_id", user.id)
        .neq("sender_role", "manager")
        .select("id")
        .maybeSingle();
      if (clientDeleteErr) return databaseErrorResponse("delete", clientDeleteErr);
      if (deletedClientMsg) {
        return Response.json({ data: deletedClientMsg }, { headers: { "Cache-Control": "no-store" } });
      }
      return Response.json({ error: "That message is unavailable or you cannot delete it." }, { status: 404 });
    }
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
