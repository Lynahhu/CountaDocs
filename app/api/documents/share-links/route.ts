import { randomBytes } from "node:crypto";
import { getRequestAuthContext } from "@/lib/manager-auth-server";
import { checkRateLimit } from "@/lib/rate-limit";

const documentIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function getPublicShareOrigin() {
  const configuredOrigin = (process.env.NEXT_PUBLIC_APP_URL || "").trim();
  const vercelHost = (
    process.env.VERCEL_PROJECT_PRODUCTION_URL
    || process.env.VERCEL_URL
    || ""
  ).trim();
  const candidate = configuredOrigin || (
    vercelHost
      ? `${/^https?:\/\//i.test(vercelHost) ? "" : "https://"}${vercelHost}`
      : ""
  );
  if (!candidate) return null;

  try {
    const url = new URL(candidate);
    const hostname = url.hostname.toLowerCase();
    if (
      url.protocol !== "https:"
      || url.username
      || url.password
      || hostname === "localhost"
      || hostname.endsWith(".localhost")
      || hostname === "[::1]"
      || hostname.startsWith("127.")
      || hostname === "0.0.0.0"
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

function databaseErrorResponse(operation: string, error: { code?: string; message: string }) {
  console.error(`Could not ${operation} a secure document share link:`, error);
  if (operation === "save" && (error.code === "42P01" || error.code === "PGRST205")) {
    return Response.json(
      { error: "Secure sharing is not set up in Supabase. Apply the shared_links migrations, then try again." },
      { status: 503 },
    );
  }
  return Response.json({ error: "Could not create a secure document share link." }, { status: 500 });
}

export async function POST(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, role, roles, user, workspaceManagerId, workspaces } = authResult.context;
  const rate = checkRateLimit("document-share-link-create", user.id, 60, 60 * 60 * 1000);
  if (!rate.allowed) {
    return Response.json(
      { error: "Too many share links created. Please try again later." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "The share link request is not valid JSON." }, { status: 400 });
  }
  if (!body || typeof body !== "object") {
    return Response.json({ error: "Choose a valid document to share." }, { status: 400 });
  }

  const values = body as Record<string, unknown>;
  const documentId = typeof values.documentId === "string" ? values.documentId.trim() : "";
  const source = values.source;
  if (!documentIdPattern.test(documentId) || (source !== "client" && source !== "accountant")) {
    return Response.json({ error: "Choose a valid document to share." }, { status: 400 });
  }

  const publicOrigin = getPublicShareOrigin();
  if (!publicOrigin) {
    return Response.json(
      { error: "A public HTTPS website URL is required for share links. Set NEXT_PUBLIC_APP_URL to your deployed site URL; do not use localhost." },
      { status: 503 },
    );
  }

  let storageBucket: "client-documents" | "accountant-private-documents";
  let filePath: string;
  let documentName: string;

  if (source === "accountant") {
    const { data: document, error } = await adminClient
      .from("accountant_private_documents")
      .select("accountant_id, manager_id, storage_path, file_name")
      .eq("id", documentId)
      .maybeSingle();
    if (error) return databaseErrorResponse("verify", error);
    if (!document) {
      return Response.json({ error: "That document was not found in your account." }, { status: 404 });
    }

    const isManagerOwner = roles.includes("manager") && document.manager_id === user.id;
    const accountantMembership = workspaces.find((workspace) =>
      workspace.managerId === document.manager_id
      && workspace.role === "accountant"
      && workspace.hasTeamAccess
    );
    const isAccountantOwner = role === "accountant"
      && document.accountant_id === user.id
      && document.manager_id === workspaceManagerId
      && Boolean(accountantMembership);
    if (!isManagerOwner && !isAccountantOwner) {
      return Response.json({ error: "That document was not found in your account." }, { status: 404 });
    }

    storageBucket = "accountant-private-documents";
    filePath = document.storage_path;
    documentName = document.file_name;
  } else {
    const { data: document, error } = await adminClient
      .from("client_documents")
      .select("client_id, storage_path, file_name")
      .eq("id", documentId)
      .maybeSingle();
    if (error) return databaseErrorResponse("verify", error);
    if (!document) {
      return Response.json({ error: "That document was not found in your account." }, { status: 404 });
    }

    const { data: client, error: clientError } = await adminClient
      .from("clients")
      .select("id, manager_id")
      .eq("id", document.client_id)
      .maybeSingle();
    if (clientError) return databaseErrorResponse("verify the workspace for", clientError);
    if (!client) {
      return Response.json({ error: "That document was not found in your account." }, { status: 404 });
    }

    let canShare = roles.includes("manager") && client.manager_id === user.id;
    if (!canShare) {
      const { data: membership, error: membershipError } = await adminClient
        .from("client_members")
        .select("client_id")
        .eq("client_id", client.id)
        .eq("user_id", user.id)
        .maybeSingle();
      if (membershipError) return databaseErrorResponse("verify your access to", membershipError);
      canShare = Boolean(membership);
    }
    if (!canShare) {
      return Response.json({ error: "That document was not found in your account." }, { status: 404 });
    }

    storageBucket = "client-documents";
    filePath = document.storage_path;
    documentName = document.file_name;
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const code = randomBytes(16).toString("base64url");
    const { data, error } = await adminClient
      .from("shared_links")
      .insert({
        code,
        storage_bucket: storageBucket,
        file_path: filePath,
        document_name: documentName,
        created_by: user.id,
      })
      .select("code, expires_at")
      .single();

    if (error?.code === "23505") continue;
    if (error) return databaseErrorResponse("save", error);
    if (!data) {
      return Response.json({ error: "Could not confirm the secure share link." }, { status: 500 });
    }

    const url = new URL(`/s/${data.code}`, publicOrigin).toString();
    return Response.json(
      { data: { url, expiresAt: data.expires_at } },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  }

  return Response.json({ error: "Could not create a unique secure share link. Please try again." }, { status: 503 });
}
