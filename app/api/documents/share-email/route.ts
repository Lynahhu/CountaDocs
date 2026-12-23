import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import nodemailer, {
  type SMTPSentMessageInfo,
  type SMTPTransportOptions,
  type Transporter,
} from "nodemailer";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getRequestAuthContext, isValidEmail } from "@/lib/manager-auth-server";
import { checkRateLimit } from "@/lib/rate-limit";

const maximumFileBytes = 18 * 1024 * 1024;
const documentQueryTimeoutMs = 15_000;
const documentDownloadTimeoutMs = 30_000;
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
const allowedRecipientProviders = new Set(["gmail", "outlook", "yahoo", "zoho"]);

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

type DocumentEmailSender = "gmail" | "zoho";
type SenderSettings = {
  provider: DocumentEmailSender;
  user: string;
  appPassword: string;
  host: string;
  port: number;
  secure: boolean;
};
type DocumentMailer = Transporter<SMTPSentMessageInfo, SMTPTransportOptions>;
type DocumentEmailPayload = {
  managerId: string;
  email: string;
  source: "client" | "accountant";
  documentId: string;
  title: string;
  recipientProvider: string;
  attachment: File | null;
};

let sharedDocumentMailer: SenderSettings & {
  connectionHost: string;
  transporter: DocumentMailer;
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

function getSenderSettings(providerOverride?: DocumentEmailSender): { settings: SenderSettings } | { error: string } {
  const provider = providerOverride || readEnvLocalSetting("DOCUMENT_EMAIL_PROVIDER") || "gmail";
  if (provider === "gmail") {
    const user = readEnvLocalSetting("GMAIL_USER");
    const appPassword = readEnvLocalSetting("GMAIL_APP_PASSWORD").replace(/\s/g, "");
    if (!user || !isValidEmail(user) || !appPassword) {
      return { error: "Configure GMAIL_USER and GMAIL_APP_PASSWORD on the server to send email attachments." };
    }
    return {
      settings: {
        provider,
        user,
        appPassword,
        host: "smtp.gmail.com",
        port: 465,
        secure: true,
      },
    };
  }

  if (provider === "zoho") {
    const user = readEnvLocalSetting("ZOHO_USER");
    const appPassword = (
      readEnvLocalSetting("ZOHO_APP_PASSWORD") || readEnvLocalSetting("ZOHO_PASS")
    ).replace(/\s/g, "");
    const host = readEnvLocalSetting("ZOHO_SMTP_HOST") || "smtp.zoho.com";
    const portValue = readEnvLocalSetting("ZOHO_SMTP_PORT") || "465";
    const port = Number(portValue);
    if (!user || !isValidEmail(user) || !appPassword) {
      return { error: "Configure ZOHO_USER and ZOHO_APP_PASSWORD (or ZOHO_PASS) on the server to send email attachments." };
    }
    if (!/^[a-zA-Z0-9.-]+$/.test(host) || !Number.isInteger(port) || (port !== 465 && port !== 587)) {
      return { error: "Configure a valid ZOHO_SMTP_HOST and set ZOHO_SMTP_PORT to 465 or 587." };
    }
    return {
      settings: {
        provider,
        user,
        appPassword,
        host,
        port,
        secure: port === 465,
      },
    };
  }

  return { error: "DOCUMENT_EMAIL_PROVIDER must be set to gmail or zoho." };
}

async function getDocumentMailer(settings: SenderSettings): Promise<DocumentMailer> {
  const connectionHost = settings.provider === "zoho"
    ? (await lookup(settings.host, { family: 4 })).address
    : settings.host;
  if (
    sharedDocumentMailer
    && sharedDocumentMailer.provider === settings.provider
    && sharedDocumentMailer.user === settings.user
    && sharedDocumentMailer.appPassword === settings.appPassword
    && sharedDocumentMailer.host === settings.host
    && sharedDocumentMailer.port === settings.port
    && sharedDocumentMailer.secure === settings.secure
    && sharedDocumentMailer.connectionHost === connectionHost
  ) {
    return sharedDocumentMailer.transporter;
  }

  sharedDocumentMailer?.transporter.close();
  const isZoho = settings.provider === "zoho";
  const transporter = nodemailer.createTransport({
    ...(settings.provider === "gmail" ? {
      pool: true,
      maxConnections: 2,
      maxMessages: 100,
    } : {}),
    connectionTimeout: isZoho ? 10_000 : 15_000,
    greetingTimeout: isZoho ? 8_000 : 10_000,
    socketTimeout: isZoho ? 20_000 : 45_000,
    host: connectionHost,
    ...(isZoho ? { servername: settings.host } : {}),
    port: settings.port,
    secure: settings.secure,
    requireTLS: isZoho && settings.port === 587,
    auth: { user: settings.user, pass: settings.appPassword },
  });
  sharedDocumentMailer = { ...settings, connectionHost, transporter };
  return transporter;
}

class DocumentEmailFailure extends Error {}

type DocumentEmailResult =
  | { status: "sent" }
  | { status: "failed"; error: string };

async function processDocumentEmail(
  adminClient: SupabaseClient,
  sender: SenderSettings,
  payload: DocumentEmailPayload,
): Promise<DocumentEmailResult> {
  const smtpContext = {
    senderProvider: sender.provider,
    fromName: "CountaDocs",
    from: sender.user,
    to: payload.email,
    replyTo: "(not set)",
    host: sender.host,
    port: sender.port,
    secure: sender.secure,
    recipientProvider: payload.recipientProvider,
  };

  try {
    let storedDocument: StoredDocument | null = null;
    if (payload.source === "accountant") {
      const { data, error } = await adminClient
        .from("accountant_private_documents")
        .select("storage_path, file_name, mime_type, size_bytes")
        .eq("id", payload.documentId)
        .eq("manager_id", payload.managerId)
        .abortSignal(AbortSignal.timeout(documentQueryTimeoutMs))
        .maybeSingle();
      if (error) {
        console.error("Could not verify a document for email sharing:", error);
        throw new DocumentEmailFailure("Could not verify that this document belongs to your workspace.");
      }
      storedDocument = data;
    } else {
      const { data, error } = await adminClient
        .from("client_documents")
        .select("client_id, storage_path, file_name, mime_type, size_bytes")
        .eq("id", payload.documentId)
        .abortSignal(AbortSignal.timeout(documentQueryTimeoutMs))
        .maybeSingle();
      if (error) {
        console.error("Could not verify a document for email sharing:", error);
        throw new DocumentEmailFailure("Could not verify that this document belongs to your workspace.");
      }
      if (data) {
        const { data: client, error: clientError } = await adminClient
          .from("clients")
          .select("id")
          .eq("id", data.client_id)
          .eq("manager_id", payload.managerId)
          .abortSignal(AbortSignal.timeout(documentQueryTimeoutMs))
          .maybeSingle();
        if (clientError) {
          console.error("Could not verify a document for email sharing:", clientError);
          throw new DocumentEmailFailure("Could not verify that this document belongs to your workspace.");
        }
        if (client) storedDocument = data;
      }
    }

    if (!storedDocument) {
      throw new DocumentEmailFailure("That document was not found in your workspace.");
    }

    const storedSize = Number(storedDocument.size_bytes);
    if (storedSize < 1 || storedSize > maximumFileBytes) {
      throw new DocumentEmailFailure("The document attachment must be between 1 byte and 18 MB.");
    }

    let attachmentBuffer: ArrayBuffer;
    if (payload.attachment) {
      if (
        payload.attachment.name !== storedDocument.file_name
        || payload.attachment.size !== storedSize
      ) {
        throw new DocumentEmailFailure("The attachment does not match the selected document.");
      }
      attachmentBuffer = await payload.attachment.arrayBuffer();
    } else {
      const bucketName = payload.source === "accountant"
        ? "accountant-private-documents"
        : "client-documents";
      try {
        const { data: downloadedBlob, error: downloadError } = await adminClient.storage
          .from(bucketName)
          .download(storedDocument.storage_path, {}, {
            signal: AbortSignal.timeout(documentDownloadTimeoutMs),
          });
        if (downloadError || !downloadedBlob) {
          console.error("Could not download stored document for email sharing:", downloadError);
          throw new DocumentEmailFailure("Could not read the document file from storage.");
        }
        attachmentBuffer = await downloadedBlob.arrayBuffer();
      } catch (error: unknown) {
        if (error instanceof DocumentEmailFailure) throw error;
        const timedOut = error instanceof DOMException && error.name === "TimeoutError";
        console.error("Could not download stored document for email sharing:", error);
        throw new DocumentEmailFailure(timedOut
          ? "The document download timed out. Please try sending again."
          : "Could not read the document file from storage.");
      }
    }

    const mimeType = resolveDocumentMimeType(
      storedDocument.file_name,
      payload.attachment?.type || storedDocument.mime_type,
    );
    if (!allowedMimeTypes.has(mimeType)) {
      throw new DocumentEmailFailure("This document file type is not supported for email attachments.");
    }

    const documentTitle = payload.title || storedDocument.file_name;
    const attachmentName = storedDocument.file_name.replace(/[\\/\0\r\n]/g, "_").slice(0, 120) || "document";
    const mailer = await getDocumentMailer(sender);
    const sendResult = await mailer.sendMail({
      from: { name: "CountaDocs", address: sender.user },
      to: payload.email,
      subject: `Document shared: ${documentTitle}`,
      text: `Hello,\n\nPlease find the attached document "${documentTitle}".`,
      attachments: [{
        filename: attachmentName,
        content: Buffer.from(attachmentBuffer),
        contentType: mimeType,
      }],
    });
    console.info("Document email SMTP response:", {
      ...smtpContext,
      accepted: sendResult.accepted,
      rejected: sendResult.rejected,
      response: sendResult.response,
      messageId: sendResult.messageId,
    });

    const normalizedRecipient = payload.email.toLowerCase();
    const recipientAccepted = sendResult.accepted.some(
      (recipient) => recipient.toLowerCase() === normalizedRecipient,
    );
    if (!recipientAccepted) {
      const senderName = sender.provider === "zoho" ? "Zoho" : "Gmail";
      const errorMessage = `${senderName} did not accept this recipient address. Check the address and try again.`;
      console.error(`${senderName} did not accept the document email recipient:`, {
        ...smtpContext,
        acceptedCount: sendResult.accepted.length,
        rejectedCount: sendResult.rejected.length,
      });
      return { status: "failed", error: errorMessage };
    }
    return { status: "sent" };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "";
    const errorCode = error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : "";
    const errorCommand = error instanceof Error && "command" in error && typeof error.command === "string"
      ? error.command
      : "";
    const dnsResolutionFailed = errorCode === "EDNS"
      || errorCode === "ENOTFOUND"
      || errorCode === "EAI_AGAIN";
    const authenticationFailed = /invalid login|app(lication)?[- ]specific password|535|534/i.test(message);
    const timedOut = errorCode === "ETIMEDOUT" || /timed out|timeout/i.test(message);
    const senderName = sender.provider === "zoho" ? "Zoho" : "Gmail";
    const errorMessage = error instanceof DocumentEmailFailure
      ? error.message
      : authenticationFailed
        ? sender.provider === "zoho"
          ? "Zoho rejected the mail credentials. Check ZOHO_USER and your Zoho app password."
          : "Google rejected the mail credentials. Check GMAIL_USER and use a Google App Password."
        : dnsResolutionFailed
          ? `${senderName} could not resolve its SMTP server (DNS). Check your internet connection and try again. No email was sent.`
          : timedOut
            ? `${senderName} SMTP timed out${errorCommand ? ` during ${errorCommand}` : ""}${errorCode ? ` (${errorCode})` : ""}. Check the recipient's Inbox and Spam before retrying.`
            : `Could not send the email through ${senderName}. Check the mail settings and try again.`;
    console.error(`Could not send a document share through ${senderName}:`, {
      ...smtpContext,
      message: errorMessage,
      error,
    });
    return { status: "failed", error: errorMessage };
  }
}

export const maxDuration = 120;

export async function POST(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, role, user, workspaceManagerId } = authResult.context;
  if (role !== "manager" || !workspaceManagerId || workspaceManagerId !== user.id) {
    return Response.json({ error: "A manager account is required to share documents." }, { status: 403 });
  }

  const senderResult = getSenderSettings();
  if ("error" in senderResult) {
    return Response.json({ error: senderResult.error }, { status: 503 });
  }
  const sender = senderResult.settings;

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

  const payload: DocumentEmailPayload = {
    managerId: workspaceManagerId,
    email: emailValue.trim(),
    source: sourceValue,
    documentId: documentIdValue,
    title: titleValue.replace(/[\r\n]+/g, " ").trim().slice(0, 120),
    recipientProvider: providerValue,
    attachment: attachedFile,
  };
  const result = await processDocumentEmail(adminClient, sender, payload);
  if (result.status === "failed") {
    return Response.json(
      { status: result.status, error: result.error },
      { status: 502, headers: { "Cache-Control": "no-store" } },
    );
  }

  return Response.json(
    { status: result.status },
    { headers: { "Cache-Control": "no-store" } },
  );
}
