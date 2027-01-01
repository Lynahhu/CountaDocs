import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeEmail } from "@/lib/manager-auth-server";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function getClientEmailRequestId(managerId: string, accountantId: string, clientId: number) {
  const digest = createHash("sha1")
    .update(`countadocs-client-email-request:${managerId}:${accountantId}:${clientId}`)
    .digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function getRequestDocumentType(label: string) {
  const value = label
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80)
    .replace(/_+$/g, "");
  return value || "other";
}

export async function resolveConnectedAccountantForWorkspace(
  adminClient: SupabaseClient,
  managerId: string,
  options: {
    accountantId?: string | null;
    accountantEmail?: string | null;
    fallbackToSingleConnectedAccountant?: boolean;
  },
): Promise<{ accountantId: string | null; error: { code?: string; message: string } | null }> {
  if (typeof options.accountantId === "string" && uuidPattern.test(options.accountantId)) {
    const { data: member, error } = await adminClient
      .from("workspace_members")
      .select("user_id")
      .eq("manager_id", managerId)
      .eq("user_id", options.accountantId)
      .eq("role", "accountant")
      .maybeSingle();
    if (error) return { accountantId: null, error };
    if (member) return { accountantId: member.user_id, error: null };
  }

  const normalizedEmail = typeof options.accountantEmail === "string"
    ? normalizeEmail(options.accountantEmail)
    : "";
  if (!normalizedEmail && !options.fallbackToSingleConnectedAccountant) {
    return { accountantId: null, error: null };
  }

  const { data: members, error: membersError } = await adminClient
    .from("workspace_members")
    .select("user_id")
    .eq("manager_id", managerId)
    .eq("role", "accountant")
    .limit(500);
  if (membersError) return { accountantId: null, error: membersError };
  const memberIds = (members ?? []).map((member) => member.user_id);
  if (memberIds.length === 0) return { accountantId: null, error: null };
  if (!normalizedEmail) {
    return {
      accountantId: options.fallbackToSingleConnectedAccountant && memberIds.length === 1
        ? memberIds[0]
        : null,
      error: null,
    };
  }

  const { data: profiles, error: profilesError } = await adminClient
    .from("profiles")
    .select("id, email, role")
    .in("id", memberIds);
  if (profilesError) return { accountantId: null, error: profilesError };

  const matchedProfile = (profiles ?? []).find((profile) =>
    profile.role === "accountant"
    && typeof profile.email === "string"
    && normalizeEmail(profile.email) === normalizedEmail
  );
  if (!matchedProfile) {
    return {
      accountantId: options.fallbackToSingleConnectedAccountant && memberIds.length === 1
        ? memberIds[0]
        : null,
      error: null,
    };
  }

  const { data: authResult, error: authError } = await adminClient.auth.admin.getUserById(matchedProfile.id);
  if (authError) return { accountantId: null, error: authError };
  if (
    !authResult.user?.email_confirmed_at
    || !authResult.user.email
    || normalizeEmail(authResult.user.email) !== normalizedEmail
  ) {
    return { accountantId: null, error: null };
  }

  return { accountantId: matchedProfile.id, error: null };
}

export async function syncClientRequestToAccountant(
  adminClient: SupabaseClient,
  params: {
    managerId: string;
    clientId: number;
    documentSet?: string | null;
    deadlineAt?: string | null;
    accountantId?: string | null;
    accountantEmail?: string | null;
  },
): Promise<boolean> {
  const { managerId, clientId, documentSet, deadlineAt, accountantId, accountantEmail } = params;
  const label = typeof documentSet === "string" ? documentSet.trim() : "";
  if (!label || label.length > 120) return false;

  const target = await resolveConnectedAccountantForWorkspace(adminClient, managerId, {
    accountantId,
    accountantEmail,
    fallbackToSingleConnectedAccountant: true,
  });
  if (target.error) {
    console.warn("Could not resolve the Accountant for a synced client request:", target.error);
    return false;
  }
  if (!target.accountantId) return false;

  const resolvedAccountantId = target.accountantId;
  const requestId = getClientEmailRequestId(managerId, resolvedAccountantId, clientId);
  const documentType = getRequestDocumentType(label);
  if (documentType === "other") return false;

  const { data: existing, error: existingError } = await adminClient
    .from("accountant_document_requests")
    .select("id, status")
    .eq("id", requestId)
    .eq("manager_id", managerId)
    .eq("accountant_id", resolvedAccountantId)
    .maybeSingle();
  if (existingError) {
    console.warn("Could not check synced accountant request:", existingError);
    return false;
  }

  if (existing) {
    if (existing.status === "pending") {
      const { error: updateError } = await adminClient
        .from("accountant_document_requests")
        .update({
          document_type: documentType,
          label,
          required_document_count: 1,
          deadline_at: deadlineAt ?? null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", existing.id)
        .eq("manager_id", managerId)
        .eq("status", "pending");
      if (updateError) {
        console.warn("Could not update synced accountant request:", updateError);
        return false;
      }
    }
    return true;
  }

  const { data: assignedRequests, error: assignedRequestsError } = await adminClient
    .from("accountant_document_requests")
    .select("id")
    .eq("manager_id", managerId)
    .eq("client_id", clientId)
    .limit(1);
  if (assignedRequestsError) {
    console.warn("Could not check existing Accountant assignments for the client:", assignedRequestsError);
    return false;
  }
  if (assignedRequests?.length) return true;

  const { error: insertError } = await adminClient
    .from("accountant_document_requests")
    .upsert({
      id: requestId,
      manager_id: managerId,
      accountant_id: resolvedAccountantId,
      client_id: clientId,
      document_type: documentType,
      label,
      required_document_count: 1,
      description: null,
      deadline_at: deadlineAt ?? null,
      status: "pending",
      created_by: managerId,
    }, { onConflict: "id", ignoreDuplicates: true });
  if (insertError) {
    console.warn("Could not insert synced accountant request:", insertError);
    return false;
  }
  return true;
}

export async function syncExistingClientRequestsForAccountant(
  adminClient: SupabaseClient,
  params: { managerId: string; accountantId: string },
): Promise<{
  syncedCount: number;
  failedCount: number;
  requiresAssignment: boolean;
  error: { code?: string; message: string } | null;
}> {
  const { managerId, accountantId } = params;
  const { data: members, error: membersError } = await adminClient
    .from("workspace_members")
    .select("user_id")
    .eq("manager_id", managerId)
    .eq("role", "accountant")
    .limit(2);
  if (membersError) {
    return { syncedCount: 0, failedCount: 0, requiresAssignment: false, error: membersError };
  }

  const isOnlyConnectedAccountant = members?.length === 1
    && members[0].user_id === accountantId;
  if (!isOnlyConnectedAccountant) {
    return { syncedCount: 0, failedCount: 0, requiresAssignment: true, error: null };
  }

  const { data: clients, error: clientsError } = await adminClient
    .from("clients")
    .select("id, document_set, deadline_at")
    .eq("manager_id", managerId)
    .limit(100);
  if (clientsError) {
    return { syncedCount: 0, failedCount: 0, requiresAssignment: false, error: clientsError };
  }

  let syncedCount = 0;
  let failedCount = 0;
  for (const client of clients ?? []) {
    if (typeof client.document_set !== "string" || !client.document_set.trim()) continue;

    const synced = await syncClientRequestToAccountant(adminClient, {
      managerId,
      clientId: Number(client.id),
      documentSet: client.document_set,
      deadlineAt: typeof client.deadline_at === "string" ? client.deadline_at : null,
      accountantId,
    });
    if (synced) syncedCount += 1;
    else failedCount += 1;
  }

  return { syncedCount, failedCount, requiresAssignment: false, error: null };
}

export async function syncClientDeadlineToExistingRequests(
  adminClient: SupabaseClient,
  params: {
    managerId: string;
    clientId: number;
    deadlineAt: string | null;
  },
) {
  const { managerId, clientId, deadlineAt } = params;
  const { error } = await adminClient
    .from("accountant_document_requests")
    .update({
      deadline_at: deadlineAt,
      updated_at: new Date().toISOString(),
    })
    .eq("manager_id", managerId)
    .eq("client_id", clientId)
    .eq("status", "pending");
  return { error };
}
