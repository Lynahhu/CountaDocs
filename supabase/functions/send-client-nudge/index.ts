/// <reference lib="deno.ns" />

import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import { getClientRequestNudgeMessage, getRequiredDocumentCount } from "../_shared/client-request-progress.ts";
import { sendClientPush } from "../_shared/send-client-push.ts";
import { sendNotification, setVapidDetails } from "web-push";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

type ChannelResult = {
  sent: number;
  skipped: number;
  targetCount: number;
  recipientCount: number;
  checked: boolean;
  failures: string[];
};

type Table<Row, Insert, Update = Partial<Insert>> = {
  Row: Row;
  Insert: Insert;
  Update: Update;
  Relationships: [];
};

type Database = {
  public: {
    Tables: {
      clients: Table<
        {
          id: string;
          manager_id: string;
          name: string;
          company_name: string;
          email: string;
          phone: string;
          document_set: string;
          requests: number;
          deadline_at: string | null;
          whatsapp_opt_in: boolean;
          whatsapp_opt_in_at: string | null;
          created_at: string;
        },
        {
          id?: string;
          manager_id: string;
          name: string;
          company_name: string;
          email: string;
          phone: string;
          document_set: string;
          requests?: number;
          deadline_at?: string | null;
          whatsapp_opt_in?: boolean;
          whatsapp_opt_in_at?: string | null;
          created_at?: string;
        }
      >;
      client_members: Table<
        { client_id: string; user_id: string; created_at: string },
        { client_id: string; user_id: string; created_at?: string }
      >;
      client_documents: Table<
        { id: string; client_id: string; created_at: string },
        { id?: string; client_id: string; created_at?: string }
      >;
      client_notification_preferences: Table<
        { user_id: string; sound_key: string; updated_at: string },
        { user_id: string; sound_key?: string; updated_at?: string }
      >;
      manager_email_allowlist: Table<
        { email: string; created_at: string; added_by: string | null },
        { email: string; added_by?: string | null }
      >;
      platform_admin_emails: Table<
        { email: string; created_at: string },
        { email: string }
      >;
      client_push_tokens: Table<
        {
          id: string;
          user_id: string;
          expo_push_token: string;
          platform: string;
          created_at: string;
          updated_at: string;
        },
        {
          id?: string;
          user_id: string;
          expo_push_token: string;
          platform: string;
          created_at?: string;
          updated_at?: string;
        }
      >;
      client_notifications: Table<
        {
          id: string;
          client_id: string;
          created_by: string;
          title: string;
          body: string;
          created_at: string;
        },
        {
          id?: string;
          client_id: string;
          created_by: string;
          title: string;
          body: string;
          created_at?: string;
        }
      >;
    };
    Views: Record<never, never>;
    Functions: Record<never, never>;
    Enums: Record<never, never>;
    CompositeTypes: Record<never, never>;
  };
};

function jsonResponse(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function sendPushNotifications(
  admin: SupabaseClient<Database>,
  clientId: string,
  title: string,
  body: string,
  notificationId: string,
): Promise<ChannelResult> {
  const result = await sendClientPush(admin, clientId, title, body, notificationId);
  return {
    sent: result.acceptedCount,
    skipped: result.skipped,
    targetCount: result.targetCount,
    recipientCount: result.recipientCount,
    checked: true,
    failures: result.failures,
  };
}

async function sendWhatsAppMessage(
  phone: string,
  companyName: string,
  documentSet: string,
): Promise<void> {
  const accessToken = Deno.env.get("WHATSAPP_ACCESS_TOKEN");
  const phoneNumberId = Deno.env.get("WHATSAPP_PHONE_NUMBER_ID");
  const templateName = Deno.env.get("WHATSAPP_TEMPLATE_NAME");
  const templateLanguage = Deno.env.get("WHATSAPP_TEMPLATE_LANGUAGE");
  const graphApiVersion = Deno.env.get("WHATSAPP_GRAPH_API_VERSION");
  const missingSecrets = [
    ["WHATSAPP_ACCESS_TOKEN", accessToken],
    ["WHATSAPP_PHONE_NUMBER_ID", phoneNumberId],
    ["WHATSAPP_TEMPLATE_NAME", templateName],
    ["WHATSAPP_TEMPLATE_LANGUAGE", templateLanguage],
    ["WHATSAPP_GRAPH_API_VERSION", graphApiVersion],
  ].filter(([, value]) => !value).map(([name]) => name);
  if (missingSecrets.length > 0) {
    throw new Error(`WhatsApp is opted in but not configured. Missing Supabase secrets: ${missingSecrets.join(", ")}.`);
  }

  if (!/^v\d+\.\d+$/.test(graphApiVersion!)) {
    throw new Error("WHATSAPP_GRAPH_API_VERSION must be a supported Meta Graph version such as v23.0.");
  }

  const internationalPhone = phone.replace(/[\s().-]/g, "");
  if (!/^\+[1-9]\d{6,14}$/.test(internationalPhone)) {
    throw new Error("The client phone number must be in international format, for example +213555010101.");
  }

  const response = await fetch(`https://graph.facebook.com/${graphApiVersion}/${phoneNumberId}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: internationalPhone.slice(1),
      type: "template",
      template: {
        name: templateName,
        language: { code: templateLanguage },
        components: [{
          type: "body",
          parameters: [
            { type: "text", text: companyName },
            { type: "text", text: documentSet },
          ],
        }],
      },
    }),
  });
  const payload = await response.json() as { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(payload.error?.message ?? `WhatsApp Cloud API rejected the message (HTTP ${response.status}).`);
  }
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return jsonResponse(405, { success: false, message: "Use POST to send a client nudge." });

  const authorization = request.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return jsonResponse(401, { success: false, message: "Sign in to send a client nudge." });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    return jsonResponse(500, { success: false, message: "Supabase function secrets are not configured." });
  }

  const userClient = createClient<Database>(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: { user }, error: authError } = await userClient.auth.getUser();
  if (authError || !user) {
    return jsonResponse(401, { success: false, message: authError?.message ?? "Your session is invalid. Sign in again." });
  }

  let body: { clientId?: unknown; message?: unknown };
  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { success: false, message: "The nudge request must contain valid JSON." });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, { success: false, message: "The nudge request must contain a client ID." });
  }
  if (typeof body.clientId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.clientId)) {
    return jsonResponse(400, { success: false, message: "Select a valid client before sending a nudge." });
  }

  const admin = createClient<Database>(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  if (!user.email) {
    return jsonResponse(403, { success: false, message: "An authorized manager email is required." });
  }
  const normalizedEmail = user.email.trim().toLowerCase();
  const [
    { data: authorizedManager, error: allowlistError },
    { data: platformAdmin, error: adminError },
  ] = await Promise.all([
    admin.from("manager_email_allowlist").select("email").eq("email", normalizedEmail).maybeSingle(),
    admin.from("platform_admin_emails").select("email").eq("email", normalizedEmail).maybeSingle(),
  ]);
  if (allowlistError || adminError) {
    return jsonResponse(500, { success: false, message: "Could not verify manager access." });
  }
  if (!authorizedManager || platformAdmin) {
    return jsonResponse(403, { success: false, message: "This email is not authorized for manager access." });
  }

  const { data: client, error: clientError } = await admin
    .from("clients")
    .select("id, name, company_name, email, phone, document_set, deadline_at, whatsapp_opt_in")
    .eq("id", body.clientId)
    .eq("manager_id", user.id)
    .maybeSingle();
  if (clientError) return jsonResponse(500, { success: false, message: `Could not load that client: ${clientError.message}` });
  if (!client) return jsonResponse(404, { success: false, message: "That client does not belong to your workspace." });

  let message = typeof body.message === "string" ? body.message.trim() : "";
  if (message.length > 500) {
    return jsonResponse(400, { success: false, message: "The nudge message cannot exceed 500 characters." });
  }
  if (!message) {
    const { count, error: documentsError } = await admin
      .from("client_documents")
      .select("id", { count: "exact", head: true })
      .eq("client_id", client.id);
    if (documentsError) {
      return jsonResponse(500, { success: false, message: `Could not check uploaded documents: ${documentsError.message}` });
    }
    message = getClientRequestNudgeMessage({
      requestName: client.document_set,
      uploadedCount: count ?? 0,
      requiredCount: getRequiredDocumentCount(client.document_set),
      deadlineAt: client.deadline_at,
    }) ?? "";
  }
  if (!message) {
    return jsonResponse(409, { success: false, message: "All requested documents are already uploaded." });
  }

  const title = "A document reminder from your accountant";
  const { data: notification, error: notificationError } = await admin
    .from("client_notifications")
    .insert({
      client_id: client.id,
      created_by: user.id,
      title,
      body: message,
    })
    .select("id")
    .single();
  if (notificationError) {
    return jsonResponse(500, { success: false, message: `Could not save the in-app reminder: ${notificationError.message}` });
  }

  // Save push enabled preference for the user role
  try {
    if (user.email) {
      const normalizedEmail = user.email.trim().toLowerCase();
      const [managerAllowlistResult, adminResult] = await Promise.all([
        admin.from("manager_email_allowlist").select("email").eq("email", normalizedEmail).maybeSingle(),
        admin.from("platform_admin_emails").select("email").eq("email", normalizedEmail).maybeSingle(),
      ]);
      const isManager = !managerAllowlistError && authorizedManager && !platformAdmin;
      
      // Save push_enabled for the appropriate table based on role
      if (role === "manager") {
        // For managers, save to the managers table
        await admin.from("managers").upsert({
          user_id: user.id,
          push_enabled: true,
          updated_at: new Date().toISOString(),
        }, { onConflict: "user_id" });
      } else {
        // For accountants, save to workspace_members
        await admin.from("workspace_members").update({ push_enabled: true }).eq("manager_id", managerId).eq("user_id", user.id).eq("role", "accountant");
      }
    }
  } catch (prefError) {
    console.error("Could not save push enabled preference:", prefError);
  }

  const push: ChannelResult = { sent: 0, skipped: 0, targetCount: 0, recipientCount: 0, checked: false, failures: [] };
  try {
    Object.assign(
      push,
      await sendPushNotifications(
        admin,
        client.id,
        title,
        message,
        notification.id,
      ),
    );
  } catch (error) {
    push.failures.push(error instanceof Error ? error.message : "Could not send a push notification.");
  }

  // Send Web Push notifications to workspace subscribers (both accountants and manager)
  let webPushSent = 0;
  try {
    const { data: subscriptions, error: subscriptionsError } = await admin
      .from("workspace_push_subscriptions")
      .select("user_id, endpoint, p256dh, auth")
      .neq("user_id", user.id)
      .limit(100);
    
    if (subscriptionsError || !subscriptions || subscriptions.length === 0) {
      // No other subscribers; still try to send to the manager if they have a subscription
      const [{ data: managerSub }, managerError] = await admin
        .from("workspace_push_subscriptions")
        .select("user_id, endpoint, p256dh, auth")
        .eq("user_id", user.id)
        .limit(1);
      
      if (managerSub && !managerError) {
        const webPushResult = await sendWebPushNotification(
          admin,
          [managerSub],
          title,
          message,
          notification.id,
        );
        webPushSent = webPushResult.sent ?? 0;
      }
    } else {
      // Send to all other subscribers (accountants and potentially manager)
      const webPushResult = await sendWebPushNotification(admin, subscriptions, title, message, notification.id);
      webPushSent = webPushResult.sent ?? 0;
    }
  } catch (webPushError) {
    console.error("Web Push notification failed:", webPushError);
  }

  const whatsapp: ChannelResult = { sent: 0, skipped: 0, targetCount: 0, recipientCount: 0, checked: false, failures: [] };
  if (client.whatsapp_opt_in) {
    try {
      await sendWhatsAppMessage(client.phone, client.company_name, client.document_set);
      whatsapp.sent = 1;
      whatsapp.targetCount = 1;
      whatsapp.recipientCount = 1;
      whatsapp.checked = true;
    } catch (error) {
      whatsapp.failures.push(error instanceof Error ? error.message : "Could not send the WhatsApp reminder.");
    }
  } else {
    whatsapp.skipped = 1;
    whatsapp.failures.push("The client has not opted in to WhatsApp reminders.");
  }

  const totalSent = push.sent + webPushSent + whatsapp.sent;
  const messageSummary = totalSent > 0
    ? `In-app reminder saved; ${push.sent} Expo push notification(s), ${webPushSent} Web Push notification(s), and ${whatsapp.sent} WhatsApp message(s) accepted.`
    : `In-app reminder saved, but no external alert was sent.`;

  return jsonResponse(200, {
    success: totalSent > 0,
    notificationId: notification.id,
    push: {
      sent: push.sent,
      skipped: push.skipped,
      targetCount: push.targetCount,
      recipientCount: push.recipientCount,
      checked: push.checked,
      failures: push.failures,
    },
    webPush: {
      sent: webPushSent,
    },
    whatsapp: { sent: whatsapp.sent, skipped: whatsapp.skipped, failures: whatsapp.failures },
    message: messageSummary,
  });
});
