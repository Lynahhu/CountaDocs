/**
 * Shared server-side security utilities: safe origin resolution and validation.
 */

const ALLOWED_LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

/**
 * Resolves a trusted application origin URL without blindly trusting spoofing-prone
 * headers like `Origin` or `X-Forwarded-Host`. Prevents open-redirect phishing on
 * payment gateway callback URLs.
 */
export function resolveTrustedOrigin(request: Request): string {
  const configuredOrigin = (process.env.NEXT_PUBLIC_APP_URL || "").trim();
  if (configuredOrigin) {
    try {
      const parsed = new URL(configuredOrigin);
      if (parsed.protocol === "https:" || ALLOWED_LOCAL_HOSTS.has(parsed.hostname)) {
        return parsed.origin;
      }
    } catch {
      // Ignore invalid env value and fall through to host validation
    }
  }

  const rawHost = (request.headers.get("host") || "localhost:3000").trim();
  const safeHostMatch = rawHost.match(/^[a-zA-Z0-9.-]+(?::\d{1,5})?$/);
  const host = safeHostMatch ? safeHostMatch[0] : "localhost:3000";
  const hostname = host.split(":")[0].toLowerCase();
  const isLocal = ALLOWED_LOCAL_HOSTS.has(hostname);
  const protocol = isLocal ? "http" : "https";

  return `${protocol}://${host}`;
}
