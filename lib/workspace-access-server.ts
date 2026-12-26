import { randomInt } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import QRCode from "qrcode";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function formatPublicWorkspaceId(sequenceNumber: number | bigint): string {
  const digits = String(sequenceNumber);
  return `WS-${digits.length >= 5 ? digits : digits.padStart(5, "0")}`;
}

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
    const code = latestRecord.code.trim().toUpperCase();
    const qrCode = await buildWorkspaceQrDataUrl(code);
    if (hasQrColumn && latestRecord.id && latestRecord.qr_code !== qrCode) {
      const { error: qrUpdateError } = await adminClient
        .from("workspace_codes")
        .update({ qr_code: qrCode })
        .eq("id", latestRecord.id)
        .eq("manager_id", managerId);
      if (qrUpdateError && !isMissingColumnError(qrUpdateError)) {
        console.error("Could not synchronize the permanent workspace QR code:", qrUpdateError);
      }
    }
    return {
      code,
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
): Promise<{
  accessCode: string;
  qrCode: string;
  publicWorkspaceId: string;
}> {
  const permanentWorkspace = await getOrCreatePermanentWorkspaceCode(adminClient, managerId);
  return {
    accessCode: permanentWorkspace.code,
    qrCode: permanentWorkspace.qrCode,
    publicWorkspaceId: permanentWorkspace.publicWorkspaceId,
  };
}

export async function getOrCreateAccountantWorkspaceAccess(
  adminClient: SupabaseClient,
  accountantId: string,
): Promise<{
  accessCode: string;
  qrCode: string;
  publicWorkspaceId: string;
}> {
  const loadExisting = async () => {
    const { data, error } = await adminClient
      .from("accountant_workspace_credentials")
      .select("access_code, qr_code")
      .eq("accountant_id", accountantId)
      .maybeSingle();
    if (error) {
      throw new Error(`Could not load Accountant access code${error.code ? ` (${error.code})` : ""}.`);
    }
    return data;
  };

  let credential = await loadExisting();
  if (!credential) {
    for (let attempt = 0; attempt < 8 && !credential; attempt += 1) {
      const accessCode = generateAccessCode();
      const qrCode = await buildWorkspaceQrDataUrl(accessCode);
      const { data, error } = await adminClient
        .from("accountant_workspace_credentials")
        .insert({ accountant_id: accountantId, access_code: accessCode, qr_code: qrCode })
        .select("access_code, qr_code")
        .maybeSingle();
      if (!error && data) {
        credential = data;
        break;
      }
      if (error?.code === "23505") {
        credential = await loadExisting();
        continue;
      }
      throw new Error(`Could not create Accountant access code${error?.code ? ` (${error.code})` : ""}.`);
    }
  }

  if (!credential) {
    throw new Error("Could not create a unique Accountant access code after several attempts.");
  }
  const qrCode = credential.qr_code || await buildWorkspaceQrDataUrl(credential.access_code);
  if (!credential.qr_code) {
    const { error } = await adminClient
      .from("accountant_workspace_credentials")
      .update({ qr_code: qrCode, updated_at: new Date().toISOString() })
      .eq("accountant_id", accountantId);
    if (error) {
      throw new Error(`Could not save Accountant QR code${error.code ? ` (${error.code})` : ""}.`);
    }
  }

  return {
    accessCode: credential.access_code,
    qrCode,
    publicWorkspaceId: `AC-${accountantId.slice(0, 8).toUpperCase()}`,
  };
}

export async function rotateAccountantWorkspaceAccess(
  adminClient: SupabaseClient,
  accountantId: string,
): Promise<{
  accessCode: string;
  qrCode: string;
  publicWorkspaceId: string;
}> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const accessCode = generateAccessCode();
    const qrCode = await buildWorkspaceQrDataUrl(accessCode);
    const { data, error } = await adminClient
      .from("accountant_workspace_credentials")
      .update({ access_code: accessCode, qr_code: qrCode, updated_at: new Date().toISOString() })
      .eq("accountant_id", accountantId)
      .select("access_code, qr_code")
      .maybeSingle();
    if (!error && data) {
      return {
        accessCode: data.access_code,
        qrCode: data.qr_code,
        publicWorkspaceId: `AC-${accountantId.slice(0, 8).toUpperCase()}`,
      };
    }
    if (error?.code === "23505") continue;
    if (error) {
      throw new Error(`Could not rotate Accountant access code${error.code ? ` (${error.code})` : ""}.`);
    }
    return getOrCreateAccountantWorkspaceAccess(adminClient, accountantId);
  }
  throw new Error("Could not generate a unique Accountant access code after several attempts.");
}
