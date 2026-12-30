import { getRequestAuthContext } from "@/lib/manager-auth-server";

const documentIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type RemoveItem = {
  id: string;
  source: "client" | "accountant";
};

function parseItems(value: unknown): RemoveItem[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 100) return null;
  const items: RemoveItem[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return null;
    const raw = entry as Record<string, unknown>;
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    const source = raw.source === "accountant" ? "accountant" : raw.source === "client" ? "client" : null;
    if (!documentIdPattern.test(id) || !source) return null;
    items.push({ id, source });
  }
  return items;
}

export async function POST(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult.response;

  const { adminClient, role, user, workspaceManagerId } = authResult.context;
  if (role !== "manager" || !workspaceManagerId || workspaceManagerId !== user.id) {
    return Response.json({ error: "A manager account is required to remove documents." }, { status: 403 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }

  const items = body && typeof body === "object"
    ? parseItems((body as Record<string, unknown>).items)
    : null;
  if (!items) {
    return Response.json({ error: "Select at least one valid document to remove." }, { status: 400 });
  }

  const removedIds: string[] = [];
  const accountantIds = items.filter((item) => item.source === "accountant").map((item) => item.id);
  const clientDocIds = items.filter((item) => item.source === "client").map((item) => item.id);

  if (accountantIds.length > 0) {
    const { data: rows, error: lookupError } = await adminClient
      .from("accountant_private_documents")
      .select("id, storage_path")
      .eq("manager_id", workspaceManagerId)
      .in("id", accountantIds);
    if (lookupError) {
      return Response.json({ error: "Could not verify the selected accountant documents." }, { status: 500 });
    }
    const foundRows = rows ?? [];
    const storagePaths = foundRows.map((row) => row.storage_path).filter(Boolean);
    if (storagePaths.length > 0) {
      await adminClient.storage.from("accountant-private-documents").remove(storagePaths);
    }
    const foundIds = foundRows.map((row) => row.id);
    if (foundIds.length > 0) {
      const { error: deleteError } = await adminClient
        .from("accountant_private_documents")
        .delete()
        .eq("manager_id", workspaceManagerId)
        .in("id", foundIds);
      if (deleteError) {
        return Response.json({ error: "Could not remove the selected accountant documents." }, { status: 500 });
      }
      for (const id of foundIds) removedIds.push(`accountant:${id}`);
    }
  }

  if (clientDocIds.length > 0) {
    const { data: rows, error: lookupError } = await adminClient
      .from("client_documents")
      .select("id, client_id, storage_path")
      .in("id", clientDocIds);
    if (lookupError) {
      return Response.json({ error: "Could not verify the selected client documents." }, { status: 500 });
    }
    const candidateRows = rows ?? [];
    const clientIds = Array.from(new Set(candidateRows.map((row) => row.client_id).filter(Boolean)));
    const { data: ownedClients, error: clientsError } = clientIds.length > 0
      ? await adminClient
        .from("clients")
        .select("id")
        .eq("manager_id", workspaceManagerId)
        .in("id", clientIds)
      : { data: [], error: null };
    if (clientsError) {
      return Response.json({ error: "Could not verify workspace ownership for the selected documents." }, { status: 500 });
    }
    const ownedClientIdSet = new Set((ownedClients ?? []).map((client) => String(client.id)));
    const ownedRows = candidateRows.filter((row) => ownedClientIdSet.has(String(row.client_id)));
    const storagePaths = ownedRows.map((row) => row.storage_path).filter(Boolean);
    if (storagePaths.length > 0) {
      await adminClient.storage.from("client-documents").remove(storagePaths);
    }
    const ownedIds = ownedRows.map((row) => row.id);
    if (ownedIds.length > 0) {
      const { error: deleteError } = await adminClient
        .from("client_documents")
        .delete()
        .in("id", ownedIds);
      if (deleteError) {
        return Response.json({ error: "Could not remove the selected client documents." }, { status: 500 });
      }
      for (const id of ownedIds) removedIds.push(id);
    }
  }

  return Response.json({ data: { removedIds } }, { headers: { "Cache-Control": "no-store" } });
}
