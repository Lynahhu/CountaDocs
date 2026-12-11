import { randomUUID } from "node:crypto";
import { checkRateLimit } from "@/lib/rate-limit";
import { getWorkspaceTeamContext } from "@/lib/workspace-team-server";
import { sendWorkspacePushNotifications } from "@/lib/workspace-push";

const bucketName = "accountant-workspace-files";
const maximumFileBytes = 20 * 1024 * 1024;
const allowedMimeTypes = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "text/csv",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

function databaseErrorResponse(operation: string, error: { code?: string; message: string }) {
  console.error(`Could not ${operation} shared workspace files:`, error);
  return Response.json(
    { error: `Could not ${operation} shared workspace files${error.code ? ` (${error.code})` : ""}.` },
    { status: 500 },
  );
}

export async function GET(request: Request) {
  const authResult = await getWorkspaceTeamContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, managerId } = authResult.context;
  const { data: files, error } = await adminClient
    .from("workspace_files")
    .select("id, uploaded_by, storage_path, file_name, mime_type, size_bytes, created_at")
    .eq("manager_id", managerId)
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) return databaseErrorResponse("load", error);

  const signedFiles = await Promise.all((files ?? []).map(async (file) => {
    const { data, error: signedUrlError } = await adminClient.storage
      .from(bucketName)
      .createSignedUrl(file.storage_path, 300);
    if (signedUrlError) throw signedUrlError;
    return { ...file, signed_url: data.signedUrl };
  })).catch((error: unknown) => ({ error }));
  if (!Array.isArray(signedFiles)) {
    console.error("Could not create secure workspace file links:", signedFiles.error);
    return Response.json({ error: "Could not create secure download links for workspace files." }, { status: 500 });
  }

  return Response.json({ data: signedFiles }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const authResult = await getWorkspaceTeamContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, managerId, user } = authResult.context;
  const rate = checkRateLimit("workspace-file-upload", user.id, 30, 60 * 60 * 1000);
  if (!rate.allowed) {
    return Response.json(
      { error: "Too many files uploaded. Please try again later." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return Response.json({ error: "Upload must be a valid multipart form." }, { status: 400 });
  }

  const file = formData.get("file");
  if (typeof File === "undefined" || !(file instanceof File)) {
    return Response.json({ error: "Choose a file to upload." }, { status: 400 });
  }
  if (file.size < 1 || file.size > maximumFileBytes) {
    return Response.json({ error: "Files must be between 1 byte and 20 MB." }, { status: 413 });
  }
  const mimeType = file.type.toLowerCase();
  if (!allowedMimeTypes.has(mimeType)) {
    return Response.json({ error: "This file type is not supported." }, { status: 415 });
  }

  const safeName = file.name
    .replace(/[\\/\0]/g, "_")
    .replace(/[^A-Za-z0-9._ -]/g, "_")
    .trim()
    .slice(0, 120) || "workspace-document";
  const storagePath = `${managerId}/${user.id}/${randomUUID()}-${safeName}`;
  const { error: uploadError } = await adminClient.storage
    .from(bucketName)
    .upload(storagePath, await file.arrayBuffer(), { contentType: mimeType, upsert: false });
  if (uploadError) {
    console.error("Could not upload a workspace document to Supabase Storage:", uploadError);
    return Response.json({ error: "Could not upload the file. Please try again." }, { status: 502 });
  }

  const { data, error } = await adminClient
    .from("workspace_files")
    .insert({
      manager_id: managerId,
      uploaded_by: user.id,
      storage_path: storagePath,
      file_name: safeName,
      mime_type: mimeType,
      size_bytes: file.size,
    })
    .select("id, uploaded_by, file_name, mime_type, size_bytes, created_at")
    .single();
  if (error) {
    const { error: cleanupError } = await adminClient.storage.from(bucketName).remove([storagePath]);
    if (cleanupError) {
      console.error("Could not remove an orphaned workspace file after metadata insertion failed:", cleanupError);
    }
    return databaseErrorResponse("save metadata for", error);
  }

  const { data: notifications, error: notificationError } = await adminClient
    .from("workspace_notifications")
    .select("id, recipient_id, title, message, related_message_id, related_file_id")
    .eq("manager_id", managerId)
    .eq("related_file_id", data.id);
  if (notificationError) {
    console.error("Could not load recipients for workspace file push notifications:", notificationError);
  } else {
    await sendWorkspacePushNotifications(adminClient, managerId, notifications ?? []);
  }

  return Response.json({ data }, { status: 201, headers: { "Cache-Control": "no-store" } });
}
