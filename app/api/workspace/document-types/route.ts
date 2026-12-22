import type { SupabaseClient } from "@supabase/supabase-js";
import { getRequestAuthContext } from "@/lib/manager-auth-server";
import {
  defaultDocumentTypes,
  type DocumentTypeOption,
} from "@/lib/document-types";

type StoredDocumentType = {
  manager_id: string;
  value: string;
  label: string;
  description: string | null;
  color: DocumentTypeOption["color"];
  is_default: boolean;
  is_enabled: boolean;
  created_at: string;
};

const typeValuePattern = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;
const typeColors = new Set(["teal", "blue", "violet", "amber"]);
const defaultTypesByValue = new Map(defaultDocumentTypes.map((option) => [option.value, option]));

function databaseErrorResponse(operation: string, error: { code?: string; message: string }) {
  console.error(`Could not ${operation} workspace document types:`, error);
  return Response.json(
    { error: `Could not ${operation} workspace document types${error.code ? ` (${error.code})` : ""}.` },
    { status: 500 },
  );
}

function parseType(value: unknown): DocumentTypeOption | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.value !== "string"
    || !typeValuePattern.test(record.value)
    || record.value === "other"
    || record.value.length > 80
    || typeof record.label !== "string"
    || !record.label.trim()
    || record.label.trim().toLocaleLowerCase() === "other"
    || record.label.trim().length > 40
    || (record.description !== undefined && record.description !== null
      && (typeof record.description !== "string" || record.description.length > 120))
  ) return null;

  const defaultType = defaultTypesByValue.get(record.value);
  if (defaultType) {
    if (record.label.trim() !== defaultType.label) return null;
    return defaultType;
  }
  if (record.color !== undefined && !typeColors.has(String(record.color))) return null;

  return {
    value: record.value,
    label: record.label.trim(),
    ...(typeof record.description === "string" && record.description.trim()
      ? { description: record.description.trim() }
      : {}),
    color: typeof record.color === "string" && typeColors.has(record.color)
      ? record.color as DocumentTypeOption["color"]
      : "teal",
  };
}

function toClientType(type: StoredDocumentType) {
  return {
    value: type.value,
    label: type.label,
    ...(type.description ? { description: type.description } : {}),
    color: type.color,
    ...(type.is_default ? { isDefault: true } : {}),
  };
}

async function ensureWorkspaceTypes(adminClient: SupabaseClient, managerId: string) {
  const { error: settingsError } = await adminClient
    .from("workspace_document_type_catalogs")
    .upsert({ manager_id: managerId }, { onConflict: "manager_id", ignoreDuplicates: true });
  if (settingsError) return { error: settingsError, data: null, legacyImported: false };

  const { data: settings, error: settingsReadError } = await adminClient
    .from("workspace_document_type_catalogs")
    .select("legacy_imported")
    .eq("manager_id", managerId)
    .single();
  if (settingsReadError) return { error: settingsReadError, data: null, legacyImported: false };

  let { data, error } = await adminClient
    .from("workspace_document_types")
    .select("manager_id, value, label, description, color, is_default, is_enabled, created_at")
    .eq("manager_id", managerId)
    .order("created_at", { ascending: true });
  if (error) return { error, data: null, legacyImported: settings.legacy_imported };

  if ((data ?? []).length === 0 && !settings.legacy_imported) {
    const defaults = defaultDocumentTypes.map((option) => ({
      manager_id: managerId,
      value: option.value,
      label: option.label,
      description: option.description ?? null,
      color: option.color ?? "teal",
      is_default: true,
      is_enabled: true,
    }));
    const seeded = await adminClient
      .from("workspace_document_types")
      .upsert(defaults, { onConflict: "manager_id,value", ignoreDuplicates: true });
    if (seeded.error) return { error: seeded.error, data: null, legacyImported: settings.legacy_imported };

    const refreshed = await adminClient
      .from("workspace_document_types")
      .select("manager_id, value, label, description, color, is_default, is_enabled, created_at")
      .eq("manager_id", managerId)
      .order("created_at", { ascending: true });
    data = refreshed.data;
    error = refreshed.error;
  }
  if (error) return { error, data: null, legacyImported: settings.legacy_imported };
  return { error: null, data: data ?? [], legacyImported: settings.legacy_imported };
}

async function getWorkspaceContext(request: Request) {
  const authResult = await getRequestAuthContext(request);
  if ("response" in authResult) return authResult;
  const { role, roles, workspaceManagerId, workspaces } = authResult.context;
  if (
    (role !== "manager" && role !== "accountant")
    || !roles.some((accountRole) => accountRole === "manager" || accountRole === "accountant")
    || !workspaceManagerId
  ) {
    return { response: Response.json({ error: "An active Manager or Accountant workspace is required." }, { status: 403 }) };
  }
  const membership = workspaces.find((workspace) => workspace.managerId === workspaceManagerId);
  if (role === "accountant" && !membership?.hasTeamAccess) {
    return { response: Response.json({ error: "This Accountant workspace does not have active team access." }, { status: 402 }) };
  }
  return { context: authResult.context };
}

export async function GET(request: Request) {
  const authResult = await getWorkspaceContext(request);
  if ("response" in authResult) return authResult.response;
  const { adminClient, workspaceManagerId } = authResult.context;
  const catalog = await ensureWorkspaceTypes(adminClient, workspaceManagerId!);
  if (catalog.error) return databaseErrorResponse("load", catalog.error);
  const data = (catalog.data ?? [])
    .filter((type) =>
      type.is_enabled
      && type.value !== "other"
      && type.label.trim().toLocaleLowerCase() !== "other"
    )
    .map((type) => toClientType(type as StoredDocumentType));
  return Response.json(
    { data, legacyImported: catalog.legacyImported },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function POST(request: Request) {
  const authResult = await getWorkspaceContext(request);
  if ("response" in authResult) return authResult.response;
  const { adminClient, role, user, workspaceManagerId } = authResult.context;
  if (role !== "manager" || workspaceManagerId !== user.id) {
    return Response.json({ error: "Only the workspace Manager can update document types." }, { status: 403 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "The document type request is invalid." }, { status: 400 });
  }
  if (!payload || typeof payload !== "object") {
    return Response.json({ error: "The document type request is invalid." }, { status: 400 });
  }
  const body = payload as Record<string, unknown>;
  const isLegacyImport = body.replace === true && body.legacyImport === true;
  if (isLegacyImport && !Array.isArray(body.types)) {
    return Response.json({ error: "The imported document type list is invalid." }, { status: 400 });
  }
  const legacyTypes = isLegacyImport
    ? (body.types as unknown[]).filter((value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return true;
      const record = value as Record<string, unknown>;
      return record.value !== "other"
        && !(typeof record.label === "string" && record.label.trim().toLocaleLowerCase() === "other");
    })
    : [];
  const parsedTypes = isLegacyImport
    ? (legacyTypes.length > 0 ? legacyTypes : defaultDocumentTypes).map(parseType)
    : [parseType(body.type)];
  if (
    parsedTypes.some((type) => type === null)
    || parsedTypes.length > 100
  ) {
    return Response.json({ error: "One or more document types are invalid or duplicated." }, { status: 400 });
  }

  const validTypes = parsedTypes.filter((type): type is DocumentTypeOption => type !== null);
  if (
    new Set(validTypes.map((type) => type.value)).size !== validTypes.length
    || new Set(validTypes.map((type) => type.label.toLocaleLowerCase())).size !== validTypes.length
  ) {
    return Response.json({ error: "One or more document types are invalid or duplicated." }, { status: 400 });
  }
  if (!isLegacyImport) {
    const type = validTypes[0];
    if (!type) return Response.json({ error: "Choose a valid document type." }, { status: 400 });
    const { data: activeTypes, error: readError } = await adminClient
      .from("workspace_document_types")
      .select("value, label")
      .eq("manager_id", workspaceManagerId!)
      .eq("is_enabled", true);
    if (readError) return databaseErrorResponse("check", readError);
    const duplicateLabel = (activeTypes ?? []).some((existing) =>
      existing.value !== type.value
      && existing.label.toLocaleLowerCase() === type.label.toLocaleLowerCase()
    );
    if (duplicateLabel) {
      return Response.json({ error: "A document type with that name already exists." }, { status: 409 });
    }
  }

  if (isLegacyImport) {
    const { error: disableError } = await adminClient
      .from("workspace_document_types")
      .update({ is_enabled: false, updated_at: new Date().toISOString() })
      .eq("manager_id", workspaceManagerId!);
    if (disableError) return databaseErrorResponse("prepare imported", disableError);
    const { error: disableRequestsError } = await adminClient
      .from("workspace_document_requests")
      .update({ is_enabled: false, updated_at: new Date().toISOString() })
      .eq("manager_id", workspaceManagerId!);
    if (disableRequestsError) return databaseErrorResponse("prepare shared document requests for", disableRequestsError);
  }

  if (validTypes.length > 0) {
    const rows = validTypes.map((type) => ({
      manager_id: workspaceManagerId,
      value: type.value,
      label: type.label,
      description: type.description ?? null,
      color: type.color ?? "teal",
      is_default: Boolean(type.isDefault),
      is_enabled: true,
      updated_at: new Date().toISOString(),
    }));
    const { error: saveError } = await adminClient
      .from("workspace_document_types")
      .upsert(rows, { onConflict: "manager_id,value" });
    if (saveError) return databaseErrorResponse("save", saveError);

    const requestRows = validTypes.map((type, index) => ({
      manager_id: workspaceManagerId!,
      document_type: type.value,
      label: type.label,
      description: type.description ?? null,
      status: "pending",
      sort_order: index,
      is_enabled: true,
      updated_at: new Date().toISOString(),
    }));
    const { error: requestSaveError } = await adminClient
      .from("workspace_document_requests")
      .upsert(requestRows, { onConflict: "manager_id,document_type" });
    if (requestSaveError) return databaseErrorResponse("save shared document requests for", requestSaveError);
  }

  if (isLegacyImport) {
    const { error: markError } = await adminClient
      .from("workspace_document_type_catalogs")
      .update({ legacy_imported: true, updated_at: new Date().toISOString() })
      .eq("manager_id", workspaceManagerId!);
    if (markError) return databaseErrorResponse("complete the migration for", markError);
  }

  const catalog = await ensureWorkspaceTypes(adminClient, workspaceManagerId!);
  if (catalog.error) return databaseErrorResponse("reload", catalog.error);
  const data = (catalog.data ?? [])
    .filter((type) =>
      type.is_enabled
      && type.value !== "other"
      && type.label.trim().toLocaleLowerCase() !== "other"
    )
    .map((type) => toClientType(type as StoredDocumentType));
  return Response.json({ data }, { headers: { "Cache-Control": "no-store" } });
}

export async function DELETE(request: Request) {
  const authResult = await getWorkspaceContext(request);
  if ("response" in authResult) return authResult.response;
  const { adminClient, role, user, workspaceManagerId } = authResult.context;
  if (role !== "manager" || workspaceManagerId !== user.id) {
    return Response.json({ error: "Only the workspace Manager can update document types." }, { status: 403 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "The document type request is invalid." }, { status: 400 });
  }
  const value = payload && typeof payload === "object"
    ? (payload as Record<string, unknown>).value
    : null;
  if (typeof value !== "string" || !typeValuePattern.test(value)) {
    return Response.json({ error: "Choose a valid document type." }, { status: 400 });
  }

  const { data: existing, error: readError } = await adminClient
    .from("workspace_document_types")
    .select("value")
    .eq("manager_id", workspaceManagerId!)
    .eq("value", value)
    .eq("is_enabled", true)
    .maybeSingle();
  if (readError) return databaseErrorResponse("load", readError);
  if (!existing) return Response.json({ error: "That document type no longer exists." }, { status: 404 });

  const { error } = await adminClient
    .from("workspace_document_types")
    .update({ is_enabled: false, updated_at: new Date().toISOString() })
    .eq("manager_id", workspaceManagerId!)
    .eq("value", value);
  if (error) return databaseErrorResponse("remove", error);

  const { error: requestDisableError } = await adminClient
    .from("workspace_document_requests")
    .update({ is_enabled: false, updated_at: new Date().toISOString() })
    .eq("manager_id", workspaceManagerId!)
    .eq("document_type", value);
  if (requestDisableError) return databaseErrorResponse("remove shared document request for", requestDisableError);

  const catalog = await ensureWorkspaceTypes(adminClient, workspaceManagerId!);
  if (catalog.error) return databaseErrorResponse("reload", catalog.error);
  const data = (catalog.data ?? [])
    .filter((type) =>
      type.is_enabled
      && type.value !== "other"
      && type.label.trim().toLocaleLowerCase() !== "other"
    )
    .map((type) => toClientType(type as StoredDocumentType));
  return Response.json({ data }, { headers: { "Cache-Control": "no-store" } });
}
