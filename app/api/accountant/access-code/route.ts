import { getRequestAuthContext } from "@/lib/manager-auth-server";
import { checkRateLimit } from "@/lib/rate-limit";
import {
  getConnectedAccountantWorkspaceAccess,
  getOrCreateAccountantWorkspaceAccess,
  rotateAccountantWorkspaceAccess,
} from "@/lib/workspace-access-server";

function accessErrorResponse(error: unknown) {
  console.error("Could not load Accountant connection credentials:", error);
  return Response.json({ error: "Could not load Accountant connection credentials." }, { status: 500 });
}

export async function GET(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;
  if (authResult.context.role !== "accountant") {
    return Response.json({ error: "An Accountant account is required." }, { status: 403 });
  }

  try {
    const data = authResult.context.workspaceManagerId
      ? await getConnectedAccountantWorkspaceAccess(
        authResult.context.adminClient,
        authResult.context.workspaceManagerId,
      )
      : await getOrCreateAccountantWorkspaceAccess(
        authResult.context.adminClient,
        authResult.context.user.id,
      );
    return Response.json({ data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error: unknown) {
    return accessErrorResponse(error);
  }
}

export async function POST(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;
  if (authResult.context.role !== "accountant") {
    return Response.json({ error: "An Accountant account is required." }, { status: 403 });
  }

  const rate = checkRateLimit("accountant-access-code-rotate", authResult.context.user.id, 5, 60 * 60 * 1000);
  if (!rate.allowed) {
    return Response.json(
      { error: "Too many connection-code changes. Please try again later." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

  try {
    if (authResult.context.workspaceManagerId) {
      const data = await getConnectedAccountantWorkspaceAccess(
        authResult.context.adminClient,
        authResult.context.workspaceManagerId,
      );
      return Response.json({ data }, { headers: { "Cache-Control": "no-store" } });
    }
    const data = await rotateAccountantWorkspaceAccess(
      authResult.context.adminClient,
      authResult.context.user.id,
    );
    return Response.json({ data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error: unknown) {
    return accessErrorResponse(error);
  }
}
