import { randomUUID } from "node:crypto";
import { defaultDocumentTypes } from "@/lib/document-types";
import { getRequestAuthContext } from "@/lib/manager-auth-server";
import { checkRateLimit } from "@/lib/rate-limit";
import { isMissingColumnError } from "@/lib/workspace-access-server";

const bucketName = "accountant-private-documents";
const maximumFileBytes = 25 * 1024 * 1024;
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
async function getAccountantContext(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult;
  const { role, roles, workspaces, workspaceManagerId } = authResult.context;
  const isDevManagerPreview = process.env.NODE_ENV === "development" && roles.includes("manager");
  if (role !== "accountant" && !isDevManagerPreview) {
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
  const authResult = await getAccountantContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, user } = authResult.context;
  const managerId = authResult.context.workspaceManagerId;
  let { data: documents, error } = await adminClient
    .from("accountant_private_documents")
    .select("id, document_type, storage_path, file_name, mime_type, size_bytes, created_at, manager_id, client_id, request_id, submission_status")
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
  const rawClientId = formData.get("client_id");
  const requestedClientId = typeof rawClientId === "string" && rawClientId.trim() ? rawClientId.trim() : null;
  if (typeof File === "undefined" || !(file instanceof File)) {
    return Response.json({ error: "Choose a document to upload." }, { status: 400 });
  }
  if (
    typeof documentType !== "string"
    || !/^[a-z0-9]+(?:_[a-z0-9]+)*$/.test(documentType)
    || documentType.length > 80
  ) {
    return Response.json({ error: "Choose a valid document type." }, { status: 400 });
  }
  if (authResult.context.workspaceManagerId) {
    const { data: workspaceType, error: typeError } = await adminClient
      .from("workspace_document_types")
      .select("value")
      .eq("manager_id", authResult.context.workspaceManagerId)
      .eq("value", documentType)
      .eq("is_enabled", true)
      .maybeSingle();
    if (typeError) return databaseErrorResponse("verify document type for", typeError);
    if (!workspaceType) {
      return Response.json({ error: "Choose a document type enabled in this workspace." }, { status: 400 });
    }
    if (requestedClientId) {
      const { data: clientRow, error: clientError } = await adminClient
        .from("clients")
        .select("id")
        .eq("manager_id", authResult.context.workspaceManagerId)
        .eq("id", requestedClientId)
        .maybeSingle();
      if (clientError) return databaseErrorResponse("verify client request for", clientError);
      if (!clientRow) {
        return Response.json({ error: "The selected client request is not in this workspace." }, { status: 400 });
      }
    }
  } else if (!defaultDocumentTypes.some((type) => type.value === documentType)) {
    return Response.json({ error: "A workspace is required for this document type." }, { status: 400 });
  }
  if (file.size < 1 || file.size > maximumFileBytes) {
    return Response.json({ error: "Documents must be between 1 byte and 25 MB." }, { status: 413 });
  }
  const mimeType = file.type.toLowerCase();
  if (!allowedMimeTypes.has(mimeType)) {
    return Response.json({ error: "This document type is not supported." }, { status: 415 });
  }

  let requestId: string | null = null;
  if (authResult.context.workspaceManagerId) {
    const { data: requestRow, error: requestError } = await adminClient
      .from("workspace_document_requests")
      .select("id")
      .eq("manager_id", authResult.context.workspaceManagerId)
      .eq("document_type", documentType)
      .eq("is_enabled", true)
      .maybeSingle();
    if (requestError) return databaseErrorResponse("find shared document request for", requestError);
    requestId = requestRow?.id ?? null;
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

  let { data, error } = await adminClient
    .from("accountant_private_documents")
    .insert({
      accountant_id: user.id,
      manager_id: authResult.context.workspaceManagerId,
      client_id: requestedClientId,
      request_id: requestId,
      submission_status: "submitted",
      document_type: documentType,
      storage_path: storagePath,
      file_name: safeName,
      mime_type: mimeType,
      size_bytes: file.size,
    })
    .select("id, document_type, file_name, mime_type, size_bytes, created_at, manager_id, client_id, request_id, submission_status")
    .single();
  if (error && isMissingColumnError(error)) {
    const fallback = await adminClient
      .from("accountant_private_documents")
      .insert({
        accountant_id: user.id,
        document_type: documentType,
        storage_path: storagePath,
        file_name: safeName,
        mime_type: mimeType,
        size_bytes: file.size,
      })
      .select("id, document_type, file_name, mime_type, size_bytes, created_at")
      .single();
    data = fallback.data
      ? {
        ...fallback.data,
        manager_id: authResult.context.workspaceManagerId,
        client_id: requestedClientId,
        request_id: requestId,
        submission_status: "submitted",
      }
      : null;
    error = fallback.error;
  }
  if (error || !data) {
    const { error: cleanupError } = await adminClient.storage.from(bucketName).remove([storagePath]);
    if (cleanupError) {
      console.error("Could not remove an orphaned Accountant document after metadata insertion failed:", cleanupError);
    }
    return databaseErrorResponse("save metadata for", error ?? { message: "No row returned." });
  }

  const { data: signedData } = await adminClient.storage.from(bucketName).createSignedUrl(storagePath, 300);

  return Response.json(
    { data: { ...data, signed_url: signedData?.signedUrl } },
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
  let { data: existing, error: lookupError } = await adminClient
    .from("accountant_private_documents")
    .select("id, storage_path, manager_id")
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
    }
  }

  const { error: deleteError } = await adminClient
    .from("accountant_private_documents")
    .delete()
    .eq("id", id)
    .eq("accountant_id", user.id);
  if (deleteError) return databaseErrorResponse("delete", deleteError);

  return Response.json({ data: { id } }, { headers: { "Cache-Control": "no-store" } });
}
