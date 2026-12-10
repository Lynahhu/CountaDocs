import { getRequestAuthContext } from "@/lib/manager-auth-server";

export async function GET(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const { role, roles, workspaceManagerId, workspaces } = authResult.context;
  if (!role) return Response.json({ error: "This email is not authorized for manager access." }, { status: 403 });

  return Response.json({ authorized: true, role, roles, workspaceManagerId, workspaces });
}
