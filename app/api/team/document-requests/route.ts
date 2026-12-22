import { getWorkspaceTeamContext } from "@/lib/workspace-team-server";

const documentTypePattern = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;

function databaseErrorResponse(operation: string, error: { code?: string; message: string }) {
  console.error(`Could not ${operation} Accountant document requests:`, error);
  return Response.json(
    { error: `Could not ${operation} Accountant document requests${error.code ? ` (${error.code})` : ""}.` },
    { status: 500 },
  );
}

export async function GET(request: Request) {
  const authResult = await getWorkspaceTeamContext(request, true);
  if ("response" in authResult) return authResult.response;

  const { adminClient, managerId, user } = authResult.context;
  if (managerId !== user.id) {
    return Response.json({ error: "Only the workspace manager can manage Accountant requests." }, { status: 403 });
  }

  const [membersResult, typesResult, assignmentsResult] = await Promise.all([
    adminClient
      .from("workspace_members")
      .select("user_id")
      .eq("manager_id", managerId)
      .eq("role", "accountant")
      .order("joined_at", { ascending: true }),
    adminClient
      .from("workspace_document_types")
      .select("value, label, description, color, is_default")
      .eq("manager_id", managerId)
      .eq("is_enabled", true)
      .neq("value", "other")
      .order("created_at", { ascending: true }),
    adminClient
      .from("accountant_document_request_assignments")
      .select("accountant_id, document_type")
      .eq("manager_id", managerId),
  ]);
  if (membersResult.error) return databaseErrorResponse("load Accountant members for", membersResult.error);
  if (typesResult.error) return databaseErrorResponse("load available document types for", typesResult.error);
  if (assignmentsResult.error) return databaseErrorResponse("load assigned document requests for", assignmentsResult.error);

  const memberIds = (membersResult.data ?? []).map((member) => member.user_id);
  const profilesResult = memberIds.length > 0
    ? await adminClient.from("profiles").select("id, full_name").in("id", memberIds)
    : { data: [], error: null };
  if (profilesResult.error) return databaseErrorResponse("load Accountant names for", profilesResult.error);
  const namesById = new Map((profilesResult.data ?? []).map((profile) => [
    profile.id,
    profile.full_name?.trim() || "Accountant",
  ]));

  return Response.json({
    data: {
      accountants: memberIds.map((id) => ({ id, name: namesById.get(id) ?? "Accountant" })),
      documentTypes: (typesResult.data ?? []).filter((type) =>
        type.value !== "other" && type.label.trim().toLocaleLowerCase() !== "other"
      ),
      assignments: (assignmentsResult.data ?? [])
        .filter((assignment) => assignment.document_type !== "other")
        .map((assignment) => ({
          accountantId: assignment.accountant_id,
          documentType: assignment.document_type,
        })),
    },
  }, { headers: { "Cache-Control": "no-store" } });
}

export async function PUT(request: Request) {
  const authResult = await getWorkspaceTeamContext(request, true);
  if ("response" in authResult) return authResult.response;

  const { adminClient, managerId, user } = authResult.context;
  if (managerId !== user.id) {
    return Response.json({ error: "Only the workspace manager can manage Accountant requests." }, { status: 403 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return Response.json({ error: "Choose an Accountant and document types." }, { status: 400 });
  }
  const body = payload as Record<string, unknown>;
  const accountantId = typeof body.accountantId === "string" ? body.accountantId : "";
  const documentTypes = body.documentTypes;
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(accountantId)
    || !Array.isArray(documentTypes)
    || documentTypes.some((type) => typeof type !== "string" || type === "other" || !documentTypePattern.test(type))
    || new Set(documentTypes).size !== documentTypes.length
    || documentTypes.length > 100
  ) {
    return Response.json({ error: "Choose a valid Accountant and document type list." }, { status: 400 });
  }

  const { data: member, error: memberError } = await adminClient
    .from("workspace_members")
    .select("user_id")
    .eq("manager_id", managerId)
    .eq("user_id", accountantId)
    .eq("role", "accountant")
    .maybeSingle();
  if (memberError) return databaseErrorResponse("verify the Accountant for", memberError);
  if (!member) return Response.json({ error: "That Accountant is not a member of this workspace." }, { status: 404 });

  if (documentTypes.length > 0) {
    const { data: enabledTypes, error: typesError } = await adminClient
      .from("workspace_document_types")
      .select("value, label")
      .eq("manager_id", managerId)
      .eq("is_enabled", true)
      .in("value", documentTypes);
    if (typesError) return databaseErrorResponse("verify document types for", typesError);
    const selectableTypes = (enabledTypes ?? []).filter((type) =>
      type.value !== "other" && type.label.trim().toLocaleLowerCase() !== "other"
    );
    if (selectableTypes.length !== documentTypes.length) {
      return Response.json({ error: "One or more selected document types are not enabled in this workspace." }, { status: 400 });
    }

    const { error: saveError } = await adminClient
      .from("accountant_document_request_assignments")
      .upsert(
        documentTypes.map((documentType) => ({
          manager_id: managerId,
          accountant_id: accountantId,
          document_type: documentType,
          assigned_by: user.id,
        })),
        { onConflict: "manager_id,accountant_id,document_type" },
      );
    if (saveError) return databaseErrorResponse("save assigned document requests for", saveError);
  }

  const { data: existingAssignments, error: existingError } = await adminClient
    .from("accountant_document_request_assignments")
    .select("id, document_type")
    .eq("manager_id", managerId)
    .eq("accountant_id", accountantId);
  if (existingError) return databaseErrorResponse("reload assigned document requests for", existingError);

  const selectedTypes = new Set(documentTypes as string[]);
  const removedIds = (existingAssignments ?? [])
    .filter((assignment) => !selectedTypes.has(assignment.document_type))
    .map((assignment) => assignment.id);
  if (removedIds.length > 0) {
    const { error: removeError } = await adminClient
      .from("accountant_document_request_assignments")
      .delete()
      .eq("manager_id", managerId)
      .eq("accountant_id", accountantId)
      .in("id", removedIds);
    if (removeError) return databaseErrorResponse("remove unselected document requests for", removeError);
  }

  return Response.json({ data: { accountantId, documentTypes } }, { headers: { "Cache-Control": "no-store" } });
}
