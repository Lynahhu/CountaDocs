import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import nodemailer, {
  type SMTPSentMessageInfo,
  type SMTPTransportOptions,
  type Transporter,
} from "nodemailer";
import { getRequestAuthContext, isValidEmail } from "@/lib/manager-auth-server";
import { checkRateLimit } from "@/lib/rate-limit";

const maximumFileBytes = 18 * 1024 * 1024;
const documentIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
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
const allowedRecipientProviders = new Set(["gmail", "outlook", "yahoo", "other"]);

const officeMimeByExtension: Record<string, string> = {
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv",
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  heic: "image/heic",
};

function resolveDocumentMimeType(fileName: string, mimeType: string) {
  const normalized = mimeType.trim().toLowerCase();
  if (allowedMimeTypes.has(normalized)) return normalized;
  const extension = fileName.split(".").pop()?.toLowerCase() ?? "";
  return officeMimeByExtension[extension] || normalized || "application/octet-stream";
}

type StoredDocument = {
  storage_path: string;
  file_name: string;
  mime_type: string;
  size_bytes: number | string;
};

type GmailMailer = Transporter<SMTPSentMessageInfo, SMTPTransportOptions>;

let sharedGmailMailer: {
  user: string;
  appPassword: string;
  transporter: GmailMailer;
} | null = null;

function readEnvLocalSetting(key: string): string {
  const fromProcess = process.env[key]?.trim();
  if (fromProcess) return fromProcess;
  try {
    const raw = readFileSync(resolve(process.cwd(), ".env.local"), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIndex = trimmed.indexOf("=");
      if (eqIndex <= 0) continue;
      if (trimmed.slice(0, eqIndex).trim() !== key) continue;
      return trimmed.slice(eqIndex + 1).trim().replace(/^["']|["']$/g, "");
    }
  } catch {
    // .env.local optional
  }
  return "";
}

function getGmailMailer(user: string, appPassword: string): GmailMailer {
  if (sharedGmailMailer?.user === user && sharedGmailMailer.appPassword === appPassword) {
    return sharedGmailMailer.transporter;
  }

  sharedGmailMailer?.transporter.close();
  const transporter = nodemailer.createTransport({
    pool: true,
    maxConnections: 2,
    maxMessages: 100,
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user, pass: appPassword },
  });
  sharedGmailMailer = { user, appPassword, transporter };
  return transporter;
}

function databaseErrorResponse(error: { code?: string; message: string }) {
  console.error("Could not verify a document for email sharing:", error);
  return Response.json(
    { error: "Could not verify that this document belongs to your workspace." },
    { status: 500 },
  );
}

export async function POST(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, role, user, workspaceManagerId } = authResult.context;
  if (role !== "manager" || !workspaceManagerId || workspaceManagerId !== user.id) {
    return Response.json({ error: "A manager account is required to share documents." }, { status: 403 });
  }

  const gmailUser = readEnvLocalSetting("GMAIL_USER");
  const gmailAppPassword = readEnvLocalSetting("GMAIL_APP_PASSWORD").replace(/\s/g, "");
  if (!gmailUser || !isValidEmail(gmailUser) || !gmailAppPassword) {
    return Response.json(
      { error: "Configure GMAIL_USER and GMAIL_APP_PASSWORD on the server to send email attachments." },
      { status: 503 },
    );
  }

  const rate = checkRateLimit("document-share-email", user.id, 10, 60 * 60 * 1000);
  if (!rate.allowed) {
    return Response.json(
      { error: "Too many document emails were sent. Please try again later." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return Response.json({ error: "Request must be a valid multipart form." }, { status: 400 });
  }

  const emailValue = formData.get("email");
  const sourceValue = formData.get("document_source");
  const documentIdValue = formData.get("document_id");
  const titleValue = formData.get("document_title");
  const providerValue = formData.get("provider");
  const file = formData.get("file");
  if (
    typeof emailValue !== "string"
    || emailValue.length > 254
    || !isValidEmail(emailValue.trim())
    || typeof providerValue !== "string"
    || !allowedRecipientProviders.has(providerValue)
    || (sourceValue !== "client" && sourceValue !== "accountant")
    || typeof documentIdValue !== "string"
    || !documentIdPattern.test(documentIdValue)
    || typeof titleValue !== "string"
  ) {
    return Response.json({ error: "Provide a valid email address and document reference." }, { status: 400 });
  }
  const attachedFile = typeof File !== "undefined" && file instanceof File ? file : null;
  if (attachedFile && (attachedFile.size < 1 || attachedFile.size > maximumFileBytes)) {
    return Response.json({ error: "The document attachment must be between 1 byte and 18 MB." }, { status: 413 });
  }

  let storedDocument: StoredDocument | null = null;
  if (sourceValue === "accountant") {
    const { data, error } = await adminClient
      .from("accountant_private_documents")
      .select("storage_path, file_name, mime_type, size_bytes")
      .eq("id", documentIdValue)
      .eq("manager_id", workspaceManagerId)
      .maybeSingle();
    if (error) return databaseErrorResponse(error);
    storedDocument = data;
  } else {
    const { data, error } = await adminClient
      .from("client_documents")
      .select("client_id, storage_path, file_name, mime_type, size_bytes")
      .eq("id", documentIdValue)
      .maybeSingle();
    if (error) return databaseErrorResponse(error);
    if (data) {
      const { data: client, error: clientError } = await adminClient
        .from("clients")
        .select("id")
        .eq("id", data.client_id)
        .eq("manager_id", workspaceManagerId)
        .maybeSingle();
      if (clientError) return databaseErrorResponse(clientError);
      if (client) storedDocument = data;
    }
  }
  if (!storedDocument) {
    return Response.json({ error: "That document was not found in your workspace." }, { status: 404 });
  }

  const storedSize = Number(storedDocument.size_bytes);
  if (storedSize < 1 || storedSize > maximumFileBytes) {
    return Response.json({ error: "The document attachment must be between 1 byte and 18 MB." }, { status: 413 });
  }

  let attachmentBuffer: ArrayBuffer;
  if (attachedFile) {
    if (
      attachedFile.name !== storedDocument.file_name
      || attachedFile.size !== storedSize
    ) {
      return Response.json({ error: "The attachment does not match the selected document." }, { status: 400 });
    }
    attachmentBuffer = await attachedFile.arrayBuffer();
  } else {
    const bucketName = sourceValue === "accountant" ? "accountant-private-documents" : "client-documents";
    const { data: downloadedBlob, error: downloadError } = await adminClient.storage
      .from(bucketName)
      .download(storedDocument.storage_path);
    if (downloadError || !downloadedBlob) {
      console.error("Could not download stored document for email sharing:", downloadError);
      return Response.json({ error: "Could not read the document file from storage." }, { status: 502 });
    }
    attachmentBuffer = await downloadedBlob.arrayBuffer();
  }

  const mimeType = resolveDocumentMimeType(
    storedDocument.file_name,
    attachedFile?.type || storedDocument.mime_type,
  );
  if (!allowedMimeTypes.has(mimeType)) {
    return Response.json({ error: "This document file type is not supported for email attachments." }, { status: 415 });
  }

  const documentTitle = titleValue.replace(/[\r\n]+/g, " ").trim().slice(0, 120) || storedDocument.file_name;
  const attachmentName = storedDocument.file_name.replace(/[\\/\0\r\n]/g, "_").slice(0, 120) || "document";
  const mailer = getGmailMailer(gmailUser, gmailAppPassword);
  try {
    const sendResult = await mailer.sendMail({
      from: { name: "CountaDocs", address: gmailUser },
      to: emailValue.trim(),
      subject: `Document shared: ${documentTitle}`,
      text: `Hello,\n\nPlease find the attached document "${documentTitle}".`,
      attachments: [{
        filename: attachmentName,
        content: Buffer.from(attachmentBuffer),
        contentType: mimeType,
      }],
    });
    const normalizedRecipient = emailValue.trim().toLowerCase();
    const recipientAccepted = sendResult.accepted.some(
      (recipient) => recipient.toLowerCase() === normalizedRecipient,
    );
    if (!recipientAccepted) {
      console.error("Gmail did not accept the document email recipient:", {
        recipientProvider: providerValue,
        acceptedCount: sendResult.accepted.length,
        rejectedCount: sendResult.rejected.length,
      });
      return Response.json({
        error: "Gmail did not accept this recipient address. Check the address and try again.",
      }, { status: 502 });
    }

    console.info("Gmail accepted the document email for sending.", {
      recipientProvider: providerValue,
      messageId: sendResult.messageId,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "";
    const authenticationFailed = /invalid login|app(lication)?[- ]specific password|535|534/i.test(message);
    console.error("Could not send a document share through Gmail:", { recipientProvider: providerValue, error });
    return Response.json({
      error: authenticationFailed
        ? "Google rejected the mail credentials. Check GMAIL_USER and use a Google App Password."
        : "Could not send the email through Gmail. Check the mail settings and try again.",
    }, { status: 502 });
  }

  return Response.json({ sent: true }, { headers: { "Cache-Control": "no-store" } });
}
