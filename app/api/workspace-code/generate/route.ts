import { NextResponse } from "next/server";
import { randomInt } from "crypto";
import QRCode from "qrcode";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { getRequestAuthContext } from "@/lib/manager-auth-server";

/**
 * POST /api/workspace-code/generate
 * Generates or retrieves permanent, non-expiring workspace access code/password + QR code.
 *
 * - Default (`regenerate: false`): returns the manager's latest active code & QR code.
 * - `regenerate: true`: generates a brand-new code & QR code and inserts it as a NEW active row
 *   in `public.workspace_codes`, keeping all previously generated codes active forever.
 */

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // excludes 0, O, 1, I, L

function generateSecureCode(): string {
  let part1 = "";
  let part2 = "";
  for (let i = 0; i < 4; i++) {
    part1 += CODE_ALPHABET.charAt(randomInt(0, CODE_ALPHABET.length));
    part2 += CODE_ALPHABET.charAt(randomInt(0, CODE_ALPHABET.length));
  }
  return `${part1}-${part2}`;
}

async function buildQrDataUrl(code: string): Promise<string> {
  return QRCode.toDataURL(code, {
    width: 360,
    margin: 2,
    color: { dark: "#163826", light: "#FFFFFF" },
  });
}

export async function POST(request: Request) {
  try {
    const ip = getClientIp(request);
    const ipLimit = checkRateLimit("ws-generate-ip", ip, 40, 15 * 60 * 1000);
    if (!ipLimit.allowed) {
      return NextResponse.json(
        { error: "Too many requests. Please try again later." },
        { status: 429, headers: { "Retry-After": String(ipLimit.retryAfterSeconds) } }
      );
    }

    const authResult = await getRequestAuthContext(request);
    if ("response" in authResult) return authResult.response;
    const user = authResult.context.user;
    if (!user.email) {
      return NextResponse.json({ error: "A verified account email is required" }, { status: 401 });
    }

    const { role } = authResult.context;
    if (role !== "manager" && role !== "platform_admin") {
      return NextResponse.json({ error: "An authorized workspace account is required" }, { status: 403 });
    }

    const supabase = authResult.context.adminClient;

    const body = await request.json().catch(() => ({}));
    const shouldRegenerate = Boolean(
      body && typeof body === "object" && (body as Record<string, unknown>).regenerate === true
    );

    if (shouldRegenerate) {
      const regenLimit = checkRateLimit("ws-regen-user", user.id, 30, 60 * 60 * 1000);
      if (!regenLimit.allowed) {
        return NextResponse.json(
          { error: "Too many code generations. Please wait a bit before creating more codes." },
          { status: 429, headers: { "Retry-After": String(regenLimit.retryAfterSeconds) } }
        );
      }
    }

    // 1. Fetch the manager's latest active row in public.workspace_codes
    let latestRecord: {
      id?: string;
      code: string;
      qr_code?: string | null;
      public_workspace_id?: string | null;
      created_at: string;
    } | null = null;
    let hasQrColumn = true;

    const { data: fullRow, error: fullError } = await supabase
      .from("workspace_codes")
      .select("id, code, qr_code, public_workspace_id, created_at")
      .eq("manager_id", user.id)
      .eq("is_active", true)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!fullError && fullRow) {
      latestRecord = fullRow;
    } else if (fullError) {
      if (/qr_code/i.test(fullError.message)) {
        hasQrColumn = false;
      }

      const fallback = await supabase
        .from("workspace_codes")
        .select("id, code, public_workspace_id, created_at")
        .eq("manager_id", user.id)
        .eq("is_active", true)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (!fallback.error && fallback.data) {
        latestRecord = fallback.data;
      } else {
        const minimalFallback = await supabase
          .from("workspace_codes")
          .select("id, code, created_at")
          .eq("manager_id", user.id)
          .eq("is_active", true)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (!minimalFallback.error && minimalFallback.data) latestRecord = minimalFallback.data;
      }
    }

    // 2. If not regenerating and a valid code already exists, return the latest active one
    if (latestRecord && !latestRecord.code.startsWith("CTD-") && !shouldRegenerate) {
      const qrCode = latestRecord.qr_code || await buildQrDataUrl(latestRecord.code);
      if (hasQrColumn && !latestRecord.qr_code && latestRecord.id) {
        await supabase
          .from("workspace_codes")
          .update({ qr_code: qrCode })
          .eq("id", latestRecord.id)
          .eq("manager_id", user.id);
      }

      const workspaceId =
        latestRecord.public_workspace_id ||
        (user.user_metadata?.workspace_id as string) ||
        "WS-00001";

      return NextResponse.json({
        code: latestRecord.code,
        qrCode,
        workspaceId,
        createdAt: latestRecord.created_at,
        permanent: true,
        isNew: false,
      });
    }

    // 3. Reuse metadata code only if no DB row exists yet and not explicitly regenerating
    const metadataCode =
      typeof user.user_metadata?.workspace_code === "string"
        ? user.user_metadata.workspace_code.trim().toUpperCase()
        : "";
    const canReuseMetadataCode =
      !latestRecord &&
      !shouldRegenerate &&
      Boolean(metadataCode) &&
      !metadataCode.startsWith("CTD-");

    let finalCode = canReuseMetadataCode ? metadataCode : "";
    let finalQrCode = finalCode ? await buildQrDataUrl(finalCode) : "";
    let assignedWorkspaceId =
      latestRecord?.public_workspace_id ||
      (user.user_metadata?.workspace_id as string) ||
      "WS-00001";
    let savedCode: string | null = null;

    for (let attempt = 0; attempt < 8; attempt++) {
      if (!finalCode || attempt > 0) {
        finalCode = generateSecureCode();
        finalQrCode = await buildQrDataUrl(finalCode);
      }

      const insertFields: Record<string, unknown> = hasQrColumn
        ? { manager_id: user.id, code: finalCode, qr_code: finalQrCode, is_active: true }
        : { manager_id: user.id, code: finalCode, is_active: true };

      // Always INSERT a new active row when regenerating (keeping previous codes active forever!)
      let savedRecord: { code: string; public_workspace_id?: string | null } | null = null;
      let persistenceError: { code: string; message: string; details?: string | null } | null = null;
      if (latestRecord && latestRecord.code.startsWith("CTD-") && !shouldRegenerate && latestRecord.id) {
        const updateFields: Record<string, unknown> = hasQrColumn
          ? { code: finalCode, qr_code: finalQrCode }
          : { code: finalCode };
        const { data: updated, error: updateError } = await supabase
          .from("workspace_codes")
          .update(updateFields)
          .eq("id", latestRecord.id)
          .eq("manager_id", user.id)
          .select("code, public_workspace_id")
          .maybeSingle();
        savedRecord = updated;
        persistenceError = updateError;
      } else {
        const { data: inserted, error: insertError } = await supabase
          .from("workspace_codes")
          .insert(insertFields)
          .select("code, public_workspace_id")
          .maybeSingle();
        savedRecord = inserted;
        persistenceError = insertError;
      }

      if (persistenceError) {
        if (
          persistenceError.code === "23505"
          && /workspace_codes_code_key|idx_workspace_codes_code/i.test(
            `${persistenceError.message} ${persistenceError.details || ""}`,
          )
        ) {
          continue;
        }

        console.error("Could not persist a workspace access code:", persistenceError);
        const requiresMigration = persistenceError.code === "23505";
        return NextResponse.json(
          {
            error: requiresMigration
              ? "Workspace-code regeneration needs the multiple-active-codes database migration applied."
              : "Could not save the workspace access code. Please try again.",
          },
          { status: 500 },
        );
      }

      if (!savedRecord) {
        console.error("Workspace-code persistence returned no saved row.");
        return NextResponse.json({ error: "Could not confirm the workspace access code was saved." }, { status: 500 });
      }

      finalCode = savedRecord.code;
      savedCode = savedRecord.code;
      if (savedRecord.public_workspace_id) assignedWorkspaceId = savedRecord.public_workspace_id;
      break;
    }

    if (!savedCode) {
      console.error("Could not generate a unique workspace access code after repeated collisions.");
      return NextResponse.json({ error: "Could not generate a unique access code. Please try again." }, { status: 500 });
    }

    return NextResponse.json({
      code: savedCode,
      qrCode: finalQrCode,
      workspaceId: assignedWorkspaceId,
      createdAt: new Date().toISOString(),
      permanent: true,
      isNew: true,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Internal Server Error";
    console.error("Workspace code generation error:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
