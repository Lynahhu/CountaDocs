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

  const { data: conversation, error: conversationError } = await adminClient
    .from("workspace_conversations")
    .select("id")
    .eq("manager_id", managerId)
    .maybeSingle();
  if (conversationError) return databaseErrorResponse("load", conversationError);
  if (!conversation) {
    return Response.json({ error: "The shared conversation is unavailable. Apply the latest database migration." }, { status: 503 });
  }

  const { data, error } = await adminClient
    .from("workspace_messages")
    .insert({
      conversation_id: conversation.id,
      manager_id: managerId,
      sender_id: user.id,
      sender_role: role,
      content,
    })
    .select("id, sender_id, sender_role, content, created_at")
    .single();
  if (error) return databaseErrorResponse("send", error);
  if (!data) return Response.json({ error: "The database did not confirm the message." }, { status: 502 });

  const { data: notifications, error: notificationError } = await adminClient
    .from("workspace_notifications")
    .select("id, recipient_id, title, message, related_message_id, related_file_id")
    .eq("manager_id", managerId)
    .eq("related_message_id", data.id);
  if (notificationError) {
    console.error("Could not load recipients for workspace message push notifications:", notificationError);
  } else {
    await sendWorkspacePushNotifications(adminClient, managerId, notifications ?? []);
  }

  const { data: profile, error: profileError } = await adminClient
    .from("profiles")
    .select("full_name")
    .eq("id", user.id)
    .maybeSingle();
  if (profileError) return databaseErrorResponse("load sender details for", profileError);

  return Response.json({
    data: {
      ...data,
      sender_name: profile?.full_name || user.email?.split("@")[0] || "Workspace member",
      read_by: [profile?.full_name || user.email?.split("@")[0] || "Workspace member"],
      read_by_ids: [user.id],
    },
  }, { status: 201, headers: { "Cache-Control": "no-store" } });
}

export async function PATCH(request: Request) {
  const authResult = await getWorkspaceTeamContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, managerId, user } = authResult.context;
  const { data: messages, error: messagesError } = await adminClient
    .from("workspace_messages")
    .select("id")
    .eq("manager_id", managerId)
    .neq("sender_id", user.id)
    .limit(500);
  if (messagesError) return databaseErrorResponse("load unread", messagesError);
  if (!messages?.length) return Response.json({ data: { readCount: 0 } });

  const readRows = messages.map((message) => ({ message_id: message.id, user_id: user.id }));
  const { data, error } = await adminClient
    .from("workspace_message_reads")
    .upsert(readRows, { onConflict: "message_id,user_id", ignoreDuplicates: true })
    .select("message_id");
  if (error) return databaseErrorResponse("mark", error);

  return Response.json({ data: { readCount: data?.length ?? 0 } });
}
