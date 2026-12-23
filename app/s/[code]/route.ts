import { NextResponse } from "next/server";
import { createAdminClient, getServerConfig } from "@/lib/manager-auth-server";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";

const codePattern = /^[A-Za-z0-9_-]{22}$/;
const allowedBuckets = new Set(["accountant-private-documents", "client-documents"]);

function messageResponse(message: string, status: number, headers: HeadersInit = {}) {
  return new Response(message, {
    status,
    headers: {
      "Cache-Control": "no-store, private",
      "Content-Type": "text/plain; charset=utf-8",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
      ...headers,
    },
  });
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ code: string }> },
) {
  const { code } = await params;
  if (!codePattern.test(code)) return messageResponse("This link was not found.", 404);

  const rate = checkRateLimit("document-share-link-redirect", getClientIp(request), 120, 60 * 1000);
  if (!rate.allowed) {
    return messageResponse("Too many requests. Please try again shortly.", 429, {
      "Retry-After": String(rate.retryAfterSeconds),
    });
  }

  const config = getServerConfig();
  if (!config) {
    console.error("Could not open a shared document link: Supabase server credentials are not configured.");
    return messageResponse("This link is temporarily unavailable.", 503);
  }

  const adminClient = createAdminClient(config);
  const { data: link, error } = await adminClient
    .from("shared_links")
    .select("storage_bucket, file_path, expires_at")
    .eq("code", code)
    .maybeSingle();
  if (error) {
    console.error("Could not look up a shared document link:", error);
    if (error.code === "42P01" || error.code === "PGRST205") {
      return messageResponse("Secure sharing is not set up yet. Please contact the site administrator.", 503);
    }
    return messageResponse("This link is temporarily unavailable.", 500);
  }
  if (!link) return messageResponse("This link was not found.", 404);
  if (Date.parse(link.expires_at) <= Date.now()) {
    return messageResponse("This link has expired.", 410);
  }
  if (!allowedBuckets.has(link.storage_bucket)) {
    console.error("A shared document link references an unsupported storage bucket.");
    return messageResponse("This link is temporarily unavailable.", 500);
  }

  const { data, error: signedUrlError } = await adminClient.storage
    .from(link.storage_bucket)
    .createSignedUrl(link.file_path, 5 * 60);
  if (signedUrlError || !data?.signedUrl) {
    console.error("Could not create a temporary storage link for a shared document:", signedUrlError);
    return messageResponse("Could not open this document. Please try again later.", 502);
  }

  const response = NextResponse.redirect(data.signedUrl, 307);
  response.headers.set("Cache-Control", "no-store, private");
  response.headers.set("Referrer-Policy", "no-referrer");
  response.headers.set("X-Robots-Tag", "noindex, nofollow");
  return response;
}
