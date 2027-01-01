import { randomUUID } from "node:crypto";
import { getRequestAuthContext } from "@/lib/manager-auth-server";
import { checkRateLimit } from "@/lib/rate-limit";
import { isMissingColumnError } from "@/lib/workspace-access-server";
import { createAndSendWorkspaceNotifications } from "@/lib/workspace-notification-delivery";

const bucketName = "accountant-private-documents";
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
async function getAccountantContext(request: Request, allowManagerRead = false) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult;
  const { role, workspaces, workspaceManagerId } = authResult.context;
  if (role !== "accountant" && !(allowManagerRead && role === "manager")) {
    return {
      response: Response.json({ error: "An Accountant account is required." }, { status: 403 }),
    };
  }
  if (role === "accountant" && workspaceManagerId) {
    const membership = workspaces.find((workspace) =>
      workspace.managerId === workspaceManagerId && workspace.role === "accountant"
    );
    if (!membership?.hasTeamAccess) {
      return {
        response: Response.json(
          { error: "This Accountant workspace does not have active team access." },
          { status: 402 },
        ),
      };
    }
  }
  return authResult;
}

function databaseErrorResponse(operation: string, error: { code?: string; message: string }) {
  console.error(`Could not ${operation} Accountant documents:`, error);
  return Response.json(
    { error: `Could not ${operation} Accountant documents${error.code ? ` (${error.code})` : ""}.` },
    { status: 500 },
  );
}

export async function GET(request: Request) {
  const authResult = await getAccountantContext(request, true);
  if ("response" in authResult) return authResult.response;

  const { adminClient, user } = authResult.context;
  if (authResult.context.role === "manager") {
    const managerId = user.id;
    const documentId = new URL(request.url).searchParams.get("documentId");
    const baseQuery = adminClient
      .from("accountant_private_documents")
      .select("id, accountant_id, manager_id, client_id, request_id, accountant_request_id, submission_status, document_type, storage_path, file_name, mime_type, size_bytes, created_at")
      .eq("manager_id", managerId);
    const documentsQuery = documentId ? baseQuery.eq("id", documentId) : baseQuery;
    const { data: managerDocuments, error: managerDocumentsError } = await documentsQuery
      .order("created_at", { ascending: false })
      .limit(documentId ? 1 : 500);
    if (managerDocumentsError) return databaseErrorResponse("load submissions for", managerDocumentsError);

    const accountantIds = Array.from(new Set((managerDocuments ?? []).map((document) => document.accountant_id)));
    const profilesResult = accountantIds.length > 0
      ? await adminClient.from("profiles").select("id, full_name").in("id", accountantIds)
      : { data: [], error: null };
    if (profilesResult.error) return databaseErrorResponse("load accountant profiles for", profilesResult.error);
    const accountantNames = new Map((profilesResult.data ?? []).map((profile) => [
      profile.id,
      profile.full_name?.trim() || "Accountant",
    ]));

    try {
      const signedDocuments = await Promise.all((managerDocuments ?? []).map(async (document) => {
        const { data, error: signedUrlError } = await adminClient.storage
          .from(bucketName)
          .createSignedUrl(document.storage_path, 60 * 60, { download: document.file_name });
        if (signedUrlError) throw signedUrlError;
        return {
          ...document,
          accountant_name: accountantNames.get(document.accountant_id) ?? "Accountant",
          signed_url: data.signedUrl,
        };
      }));
      return Response.json({ data: signedDocuments }, { headers: { "Cache-Control": "no-store" } });
    } catch (error: unknown) {
      console.error("Could not create secure manager links for Accountant submissions:", error);
      return Response.json({ error: "Could not create secure download links for Accountant submissions." }, { status: 500 });
    }
  }

  const managerId = authResult.context.workspaceManagerId;
  let { data: documents, error } = await adminClient
    .from("accountant_private_documents")
    .select("id, document_type, storage_path, file_name, mime_type, size_bytes, created_at, manager_id, client_id, request_id, accountant_request_id, submission_status")
    .eq("accountant_id", user.id)
    .eq("manager_id", managerId)
    .order("created_at", { ascending: false })
    .limit(100);
  if (error && isMissingColumnError(error)) {
    const fallback = await adminClient
      .from("accountant_private_documents")
      .select("id, document_type, storage_path, file_name, mime_type, size_bytes, created_at")
      .eq("accountant_id", user.id)
      .order("created_at", { ascending: false })
      .limit(100);
    documents = (fallback.data ?? []).map((row) => ({
      ...row,
      manager_id: null,
      client_id: null,
      request_id: null,
      accountant_request_id: null,
      submission_status: "pending",
    }));
    error = fallback.error;
  }
  if (error) return databaseErrorResponse("load", error);

  try {
    const scopedDocuments = (documents ?? []).filter((document) =>
      document.manager_id && document.manager_id === managerId
    );
    const signedDocuments = await Promise.all(scopedDocuments.map(async (document) => {
      const { data, error: signedUrlError } = await adminClient.storage
        .from(bucketName)
        .createSignedUrl(document.storage_path, 300);
      if (signedUrlError) throw signedUrlError;
      return { ...document, signed_url: data.signedUrl };
    }));
    return Response.json({ data: signedDocuments }, { headers: { "Cache-Control": "no-store" } });
  } catch (error: unknown) {
    console.error("Could not create secure Accountant document links:", error);
    return Response.json({ error: "Could not create secure download links for Accountant documents." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const authResult = await getAccountantContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, user } = authResult.context;
  const managerId = authResult.context.workspaceManagerId;
  if (!managerId) {
    return Response.json(
      { error: "Join a manager workspace before uploading documents." },
      { status: 409 },
    );
  }
  const rate = checkRateLimit("accountant-document-upload", user.id, 30, 60 * 60 * 1000);
  if (!rate.allowed) {
    return Response.json(
      { error: "Too many documents uploaded. Please try again later." },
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
  const documentType = formData.get("document_type");
  const rawRequestId = formData.get("accountant_request_id");
  const accountantRequestId = typeof rawRequestId === "string" ? rawRequestId.trim() : "";
  if (typeof File === "undefined" || !(file instanceof File)) {
    return Response.json({ error: "Choose a document to upload." }, { status: 400 });
  }
  if (
    typeof documentType !== "string"
    || !/^[a-z0-9]+(?:_[a-z0-9]+)*$/.test(documentType)
    || documentType === "other"
    || documentType.length > 80
  ) {
    return Response.json({ error: "Choose a valid document type." }, { status: 400 });
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(accountantRequestId)) {
    return Response.json({ error: "Select a specific document request before uploading." }, { status: 400 });
  }
  const { data: requestedDocument, error: requestError } = await adminClient
    .from("accountant_document_requests")
    .select("id, document_type, label, client_id, status, submitted_at, required_document_count")
    .eq("id", accountantRequestId)
    .eq("manager_id", managerId)
    .eq("accountant_id", user.id)
    .maybeSingle();
  if (requestError) return databaseErrorResponse("verify the exact document request for", requestError);
  if (!requestedDocument) {
    return Response.json({ error: "That document request is not assigned to your account." }, { status: 403 });
  }
  if (
    requestedDocument.document_type === "other"
    || requestedDocument.label.trim().toLocaleLowerCase() === "other"
  ) {
    return Response.json({ error: "The Other document type is no longer available." }, { status: 409 });
  }
  if (requestedDocument.status === "cancelled") {
    return Response.json({ error: "That document request has been cancelled." }, { status: 409 });
  }
  if (requestedDocument.document_type !== documentType) {
    return Response.json({ error: "The document type does not match the selected request." }, { status: 400 });
  }
  if (file.size < 1 || file.size > maximumFileBytes) {
    return Response.json({ error: "Documents must be between 1 byte and 20 MB." }, { status: 413 });
  }
  const mimeType = file.type.toLowerCase();
  if (!allowedMimeTypes.has(mimeType)) {
    return Response.json({ error: "This document type is not supported." }, { status: 415 });
  }

  const safeName = file.name
    .replace(/[\\/\0]/g, "_")
    .replace(/[^A-Za-z0-9._ -]/g, "_")
    .trim()
    .slice(0, 120) || "accountant-document";
  const storagePath = `${user.id}/${randomUUID()}-${safeName}`;
  const { error: uploadError } = await adminClient.storage
    .from(bucketName)
    .upload(storagePath, await file.arrayBuffer(), { contentType: mimeType, upsert: false });
  if (uploadError) {
    console.error("Could not upload an Accountant document to Supabase Storage:", uploadError);
    return Response.json({ error: "Could not upload the document. Please try again." }, { status: 502 });
  }

  const { data: signedData, error: signedUrlError } = await adminClient.storage
    .from(bucketName)
    .createSignedUrl(storagePath, 300);
  if (signedUrlError || !signedData) {
    if (signedUrlError) {
      console.error("Could not create a secure link for an uploaded Accountant document:", signedUrlError);
    }
    const { error: cleanupError } = await adminClient.storage.from(bucketName).remove([storagePath]);
    if (cleanupError) {
      console.error("Could not remove an Accountant document after its secure link could not be created:", cleanupError);
    }
    return Response.json({ error: "Could not prepare a secure link for the uploaded document." }, { status: 502 });
  }

  const { data, error } = await adminClient
    .from("accountant_private_documents")
    .insert({
      accountant_id: user.id,
      manager_id: managerId,
      client_id: requestedDocument.client_id === null ? null : String(requestedDocument.client_id),
      request_id: null,
      accountant_request_id: requestedDocument.id,
      submission_status: "submitted",
      document_type: documentType,
      storage_path: storagePath,
      file_name: safeName,
      mime_type: mimeType,
      size_bytes: file.size,
    })
    .select("id, document_type, file_name, mime_type, size_bytes, created_at, manager_id, client_id, request_id, accountant_request_id, submission_status")
    .single();
  if (error || !data) {
    const { error: cleanupError } = await adminClient.storage.from(bucketName).remove([storagePath]);
    if (cleanupError) {
      console.error("Could not remove an orphaned Accountant document after metadata insertion failed:", cleanupError);
    }
    return databaseErrorResponse("save metadata for", error ?? { message: "No row returned." });
  }

  const { data: updatedRequest, error: requestUpdateError } = await adminClient
    .from("accountant_document_requests")
    .select("id, status, submitted_at, required_document_count")
    .eq("id", requestedDocument.id)
    .eq("manager_id", managerId)
    .eq("accountant_id", user.id)
    .maybeSingle();
  if (requestUpdateError) {
    return databaseErrorResponse("load the updated Accountant request for", requestUpdateError);
  }

  const { count: uploadedRequestDocuments, error: requestProgressError } = await adminClient
    .from("accountant_private_documents")
    .select("id", { count: "exact", head: true })
    .eq("accountant_request_id", requestedDocument.id)
    .eq("manager_id", managerId)
    .eq("accountant_id", user.id);
  if (requestProgressError) {
    console.error("Could not verify Accountant request completion after upload:", requestProgressError);
  }
  const requestComplete = requestProgressError
    ? false
    : (uploadedRequestDocuments ?? 0) >= requestedDocument.required_document_count;
  const submittedAt = updatedRequest?.submitted_at ?? data.created_at;

  if (requestComplete) {
    const { error: overdueCleanupError } = await adminClient
      .from("workspace_notifications")
      .update({ is_read: true, web_push_status: "skipped", web_push_claimed_at: null })
      .eq("manager_id", managerId)
      .eq("recipient_id", user.id)
      .eq("accountant_request_id", requestedDocument.id)
      .in("type", ["reminder", "nudge"])
      .in("title", [`Overdue: ${requestedDocument.label}`, `Reminder: ${requestedDocument.label}`])
      .or("web_push_status.is.null,web_push_status.eq.pending");
    if (overdueCleanupError) {
      console.error("Could not clear pending reminders for the completed Accountant request:", overdueCleanupError);
    }
  }

  const accountantName = typeof user.user_metadata?.full_name === "string" && user.user_metadata.full_name.trim()
    ? user.user_metadata.full_name.trim()
    : user.email?.split("@")[0] || "Accountant";
  let notificationDelivery:
    | { pushDelivery: Awaited<ReturnType<typeof createAndSendWorkspaceNotifications>>["pushDelivery"] }
    | { error: string; statusCode: number; errorCode?: string }
    | undefined;
  try {
    const { notifications: managerNotifs, pushDelivery } = await createAndSendWorkspaceNotifications(
      adminClient,
      managerId,
      [{
        manager_id: managerId,
        recipient_id: managerId,
        sender_id: user.id,
        accountant_request_id: requestedDocument.id,
        type: "file",
        title: "Document submitted",
        message: `${accountantName} uploaded a file for ${requestedDocument.label}.`,
      }],
    );
    if (managerNotifs.length > 0) {
      console.info("[Document Submit Push] Notification DB insert and delivery result:", {
        managerId,
        notificationId: managerNotifs[0].id,
        recipientId: managerNotifs[0].recipient_id,
        senderId: managerNotifs[0].sender_id,
        title: managerNotifs[0].title,
        ...pushDelivery,
      });
    }
    notificationDelivery = { pushDelivery };
  } catch (notificationError: unknown) {
    const record = notificationError !== null && typeof notificationError === "object"
      ? notificationError as { code?: unknown; status?: unknown; message?: unknown }
      : null;
    const message = notificationError instanceof Error
      ? notificationError.message
      : typeof record?.message === "string" ? record.message : String(notificationError);
    const statusCode = typeof record?.status === "number" && record.status >= 400 && record.status <= 599
      ? record.status
      : 500;
    const errorCode = typeof record?.code === "string" ? record.code : undefined;
    console.error("[Document Submit Push] Notification creation or delivery failed:", {
      statusCode,
      errorCode,
      message,
    });
    notificationDelivery = { error: message, statusCode, ...(errorCode ? { errorCode } : {}) };
  }

  return Response.json(
    {
      data: { ...data, signed_url: signedData.signedUrl },
      notificationDelivery,
      request: updatedRequest ?? {
        id: requestedDocument.id,
        status: requestComplete ? "submitted" : "pending",
        submitted_at: submittedAt,
      },
    },
    { status: 201, headers: { "Cache-Control": "no-store" } },
  );
}

export async function DELETE(request: Request) {
  const authResult = await getAccountantContext(request);
  if ("response" in authResult) return authResult.response;

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  const id = payload && typeof payload === "object" && typeof (payload as Record<string, unknown>).id === "string"
    ? (payload as Record<string, unknown>).id as string
    : "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return Response.json({ error: "A valid document ID is required." }, { status: 400 });
  }

  const { adminClient, user } = authResult.context;
  const managerId = authResult.context.workspaceManagerId;
  if (!managerId) {
    return Response.json({ error: "Join a manager workspace before removing documents." }, { status: 409 });
  }

  let { data: existing, error: lookupError } = await adminClient
    .from("accountant_private_documents")
    .select("id, storage_path, manager_id, accountant_request_id")
    .eq("id", id)
    .eq("accountant_id", user.id)
    .eq("manager_id", managerId)
    .maybeSingle();
  if (lookupError && isMissingColumnError(lookupError)) {
    const fallbackLookup = await adminClient
      .from("accountant_private_documents")
      .select("id, storage_path")
      .eq("id", id)
      .eq("accountant_id", user.id)
      .maybeSingle();
    existing = null;
    lookupError = fallbackLookup.error;
  }
  if (lookupError) return databaseErrorResponse("find", lookupError);
  if (!existing) {
    return Response.json({ error: "That document was not found." }, { status: 404 });
  }
  if (existing.storage_path) {
    const { error: storageError } = await adminClient.storage.from(bucketName).remove([existing.storage_path]);
    if (storageError) {
      console.error("Could not remove Accountant document from storage:", storageError);
      return Response.json({ error: "Could not remove the document. Please try again." }, { status: 502 });
    }
  }

  const { error: deleteError } = await adminClient
    .from("accountant_private_documents")
    .delete()
    .eq("id", id)
    .eq("accountant_id", user.id)
    .eq("manager_id", managerId);
  if (deleteError) return databaseErrorResponse("delete", deleteError);

  let updatedRequest: { id: string; status: string; submitted_at: string | null } | null = null;
  if (existing.accountant_request_id) {
    const remainingDocumentsResult = await adminClient
      .from("accountant_private_documents")
      .select("id", { count: "exact", head: true })
      .eq("manager_id", managerId)
      .eq("accountant_id", user.id)
      .eq("accountant_request_id", existing.accountant_request_id);
    if (remainingDocumentsResult.error) {
      return databaseErrorResponse("check remaining files for", remainingDocumentsResult.error);
    }

    const requestResult = await adminClient
      .from("accountant_document_requests")
      .select("id, status, submitted_at, required_document_count")
      .eq("id", existing.accountant_request_id)
      .eq("manager_id", managerId)
      .eq("accountant_id", user.id)
      .maybeSingle();
    if (requestResult.error) {
      return databaseErrorResponse("load the request status after removing", requestResult.error);
    }
    if (requestResult.data && requestResult.data.status !== "cancelled") {
      const requestComplete = (remainingDocumentsResult.count ?? 0) >= Math.max(1, requestResult.data.required_document_count);
      const { data: refreshedRequest, error: updateError } = await adminClient
        .from("accountant_document_requests")
        .update({
          status: requestComplete ? "submitted" : "pending",
          submitted_at: requestComplete ? requestResult.data.submitted_at : null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", existing.accountant_request_id)
        .eq("manager_id", managerId)
        .eq("accountant_id", user.id)
        .select("id, status, submitted_at")
        .single();
      if (updateError) return databaseErrorResponse("update the request after removing", updateError);
      updatedRequest = refreshedRequest;
    } else {
      updatedRequest = requestResult.data;
    }
  }

  return Response.json({
    data: { id, request: updatedRequest },
  }, { headers: { "Cache-Control": "no-store" } });
}
