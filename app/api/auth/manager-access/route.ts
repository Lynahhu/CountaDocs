import { getManagerAccountRole, getManagerSessionState, getRequestAuthContext } from "@/lib/manager-auth-server";

export async function GET(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const email = authResult.context.user.email;
  if (!email) return Response.json({ error: "A verified email account is required." }, { status: 401 });

  const { role, error } = await getManagerAccountRole(authResult.context.adminClient, email);
  if (error) {
    console.error("Could not check manager or platform administrator access:", error);
    return Response.json({ error: "Could not verify access. Please try again later." }, { status: 500 });
  }
  if (!role) return Response.json({ error: "This email is not authorized for manager access." }, { status: 403 });

  if (role === "manager") {
    const sessionState = await getManagerSessionState(
      authResult.context.adminClient,
      authResult.context.user.id,
      authResult.context.sessionId,
    );
    if (sessionState.error) {
      console.error("Could not check the manager session:", sessionState.error);
      return Response.json({ error: "Could not verify the manager session. Please try again later." }, { status: 500 });
    }
    if (!sessionState.active || !sessionState.expiresAt) {
      return Response.json({ error: "This manager session expired or was revoked. Verify your email again." }, { status: 401 });
    }

    return Response.json({ authorized: true, role, sessionExpiresAt: sessionState.expiresAt });
  }

  return Response.json({ authorized: true, role });
}
