import { randomInt } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import QRCode from "qrcode";
import { normalizeEmail } from "@/lib/manager-auth-server";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function isMissingColumnError(error: { code?: string; message?: string } | null | undefined) {
  if (!error) return false;
  return error.code === "42703" || error.code === "PGRST204" || /column .* does not exist/i.test(error.message ?? "");
}

export function generateAccessCode(): string {
  let part1 = "";
  let part2 = "";
  for (let i = 0; i < 4; i += 1) {
    part1 += CODE_ALPHABET.charAt(randomInt(0, CODE_ALPHABET.length));
    part2 += CODE_ALPHABET.charAt(randomInt(0, CODE_ALPHABET.length));
  }
  return `${part1}-${part2}`;
}

export async function buildWorkspaceQrDataUrl(value: string): Promise<string> {
  return QRCode.toDataURL(value, {
    width: 360,
    margin: 2,
    color: { dark: "#163826", light: "#FFFFFF" },
  });
}

export async function getOrCreatePermanentWorkspaceCode(
  adminClient: SupabaseClient,
  managerId: string,
): Promise<{
  code: string;
  qrCode: string;
  publicWorkspaceId: string;
  createdAt: string;
}> {
  let latestRecord: {
    id?: string;
    code: string;
    qr_code?: string | null;
    public_workspace_id?: string | null;
    created_at: string;
  } | null = null;
  let hasQrColumn = true;

  const fullResult = await adminClient
    .from("workspace_codes")
    .select("id, code, qr_code, public_workspace_id, created_at")
    .eq("manager_id", managerId)
    .eq("is_active", true)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!fullResult.error && fullResult.data) {
    latestRecord = fullResult.data;
  } else if (fullResult.error) {
    if (/qr_code/i.test(fullResult.error.message)) hasQrColumn = false;
    const fallback = await adminClient
      .from("workspace_codes")
      .select("id, code, public_workspace_id, created_at")
      .eq("manager_id", managerId)
      .eq("is_active", true)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!fallback.error && fallback.data) {
      latestRecord = fallback.data;
    } else {
      const minimalFallback = await adminClient
        .from("workspace_codes")
        .select("id, code, created_at")
        .eq("manager_id", managerId)
        .eq("is_active", true)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (!minimalFallback.error && minimalFallback.data) latestRecord = minimalFallback.data;
    }
  }

  if (latestRecord && !latestRecord.code.startsWith("CTD-")) {
    const qrCode = latestRecord.qr_code || await buildWorkspaceQrDataUrl(latestRecord.code);
    if (hasQrColumn && !latestRecord.qr_code && latestRecord.id) {
      await adminClient
        .from("workspace_codes")
        .update({ qr_code: qrCode })
        .eq("id", latestRecord.id)
        .eq("manager_id", managerId);
    }
    return {
      code: latestRecord.code.trim().toUpperCase(),
      qrCode,
      publicWorkspaceId: latestRecord.public_workspace_id || "WS-00001",
      createdAt: latestRecord.created_at,
    };
  }

  let finalCode = "";
  let finalQrCode = "";
  let publicWorkspaceId = latestRecord?.public_workspace_id || "WS-00001";
  let createdAt = new Date().toISOString();

  for (let attempt = 0; attempt < 8; attempt += 1) {
    finalCode = generateAccessCode();
    finalQrCode = await buildWorkspaceQrDataUrl(finalCode);

    if (latestRecord && latestRecord.code.startsWith("CTD-") && latestRecord.id) {
      const updateFields = hasQrColumn ? { code: finalCode, qr_code: finalQrCode } : { code: finalCode };
      const { data: updated, error: updateError } = await adminClient
        .from("workspace_codes")
        .update(updateFields)
        .eq("id", latestRecord.id)
        .eq("manager_id", managerId)
        .select("code, public_workspace_id, created_at")
        .maybeSingle();
      if (!updateError && updated) {
        finalCode = updated.code;
        publicWorkspaceId = updated.public_workspace_id || publicWorkspaceId;
        createdAt = updated.created_at || createdAt;
        return { code: finalCode, qrCode: finalQrCode, publicWorkspaceId, createdAt };
      }
      if (updateError && updateError.code === "23505") continue;
      break;
    }

    const insertResult = hasQrColumn
      ? await adminClient
        .from("workspace_codes")
        .insert({ manager_id: managerId, code: finalCode, qr_code: finalQrCode, is_active: true })
        .select("code, public_workspace_id, created_at")
        .maybeSingle()
      : await adminClient
        .from("workspace_codes")
        .insert({ manager_id: managerId, code: finalCode, is_active: true })
        .select("code, public_workspace_id, created_at")
        .maybeSingle();
    const inserted = insertResult.data;
    const insertError = insertResult.error;
    if (!insertError && inserted) {
      finalCode = inserted.code;
      publicWorkspaceId = inserted.public_workspace_id || publicWorkspaceId;
      createdAt = inserted.created_at || createdAt;
      return { code: finalCode, qrCode: finalQrCode, publicWorkspaceId, createdAt };
    }
    if (insertError && insertError.code === "23505") continue;
    break;
  }

  return {
    code: finalCode,
    qrCode: finalQrCode,
    publicWorkspaceId,
    createdAt,
  };
}

export async function getConnectedAccountantWorkspaceAccess(
  adminClient: SupabaseClient,
  managerId: string,
  userId: string,
  userEmail: string | undefined,
): Promise<{
  accessCode: string;
  qrCode: string;
  publicWorkspaceId: string;
}> {
  const permanentWorkspace = await getOrCreatePermanentWorkspaceCode(adminClient, managerId);

  const memberResult = await adminClient
    .from("workspace_members")
    .select("joined_access_code, joined_qr_code")
    .eq("manager_id", managerId)
    .eq("user_id", userId)
    .maybeSingle();

  if (!memberResult.error && memberResult.data?.joined_access_code) {
    const joinedCode = memberResult.data.joined_access_code.trim().toUpperCase();
    const joinedQr = memberResult.data.joined_qr_code || await buildWorkspaceQrDataUrl(joinedCode);
    return {
      accessCode: joinedCode,
      qrCode: joinedQr,
      publicWorkspaceId: permanentWorkspace.publicWorkspaceId,
    };
  }

  if (userEmail) {
    const invitationResult = await adminClient
      .from("manager_accountant_invitations")
      .select("access_code, qr_code")
      .eq("manager_id", managerId)
      .eq("invitee_email", normalizeEmail(userEmail))
      .is("revoked_at", null)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!invitationResult.error && invitationResult.data?.access_code) {
      const inviteCode = invitationResult.data.access_code.trim().toUpperCase();
      const inviteQr = invitationResult.data.qr_code || await buildWorkspaceQrDataUrl(inviteCode);
      return {
        accessCode: inviteCode,
        qrCode: inviteQr,
        publicWorkspaceId: permanentWorkspace.publicWorkspaceId,
      };
    }
  }

  return {
    accessCode: permanentWorkspace.code,
    qrCode: permanentWorkspace.qrCode,
    publicWorkspaceId: permanentWorkspace.publicWorkspaceId,
  };
}
