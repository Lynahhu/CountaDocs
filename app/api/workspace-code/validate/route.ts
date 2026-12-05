import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";

/**
 * POST /api/workspace-code/validate
 * Validates a permanent workspace access code / QR code entered in the mobile app.
 *
 * Security hardening:
 * - Strict format validation (prevents PostgREST filter injection)
 * - IP-based rate limiting (prevents brute-force guessing)
 * - Uses exact-match RPC / safe `.in()` query (never leaks table rows or private emails)
 */

const VALID_INPUT_REGEX = /^[A-Z0-9-]{4,20}$/;

export async function POST(request: Request) {
  try {
    const ip = getClientIp(request);
    const rate = checkRateLimit("ws-validate", ip, 15, 15 * 60 * 1000);
    if (!rate.allowed) {
      return NextResponse.json(
        { valid: false, error: "Too many verification attempts. Please wait a few minutes and try again." },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSeconds) } }
      );
    }

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const keyToUse = supabaseServiceKey || supabaseAnonKey;

    if (!supabaseUrl || !keyToUse) {
      return NextResponse.json({ error: "Supabase not configured" }, { status: 500 });
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ valid: false, error: "Invalid request payload" }, { status: 400 });
    }

    const rawInput = String((body as Record<string, unknown>).code || "")
      .trim()
      .toUpperCase();

    if (!rawInput || !VALID_INPUT_REGEX.test(rawInput)) {
      return NextResponse.json({
        valid: false,
        error: "Invalid code format. Please check and try again.",
      }, { status: 400 });
    }

    const cleaned = rawInput.replace(/[^A-Z0-9]/g, "");
    const formatted = cleaned.length === 8 ? `${cleaned.slice(0, 4)}-${cleaned.slice(4)}` : rawInput;
    const candidates = Array.from(new Set([rawInput, formatted]));

    const supabase = createClient(supabaseUrl, keyToUse, {
      auth: { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false },
    });

    let managerId: string | null = null;
    let workspaceId: string | null = null;
    let isActive = true;

    // 1. Prefer hardened RPC lookup when service role key & migration are present
    try {
      const { data: rpcRows, error: rpcError } = await supabase.rpc("validate_workspace_code", {
        p_code: formatted,
      });
      if (!rpcError && Array.isArray(rpcRows) && rpcRows.length > 0) {
        const match = rpcRows[0] as {
          manager_id?: string;
          public_workspace_id?: string | null;
          is_active?: boolean;
        };
        if (match.manager_id) {
          managerId = match.manager_id;
          workspaceId = match.public_workspace_id || null;
          isActive = match.is_active !== false;
        }
      }
    } catch {
      // RPC may not exist yet; fall back to safe .in() lookup
    }

    // 2. Fallback safe parameterized `.in()` lookup on workspace_codes
    if (!managerId) {
      try {
        const { data } = await supabase
          .from("workspace_codes")
          .select("manager_id, is_active, public_workspace_id")
          .in("code", candidates)
          .limit(1)
          .maybeSingle();

        if (data?.manager_id) {
          managerId = data.manager_id;
          workspaceId = (data as { public_workspace_id?: string | null }).public_workspace_id || null;
          isActive = data.is_active !== false;
        }
      } catch {
        // Ignore if column or table differs; try without public_workspace_id
        try {
          const { data } = await supabase
            .from("workspace_codes")
            .select("manager_id, is_active")
            .in("code", candidates)
            .limit(1)
            .maybeSingle();
          if (data?.manager_id) {
            managerId = data.manager_id;
            isActive = data.is_active !== false;
          }
        } catch {
          // Ignore
        }
      }
    }

    if (!managerId || !isActive) {
      return NextResponse.json({
        valid: false,
        error: "Invalid code. Please check and try again.",
      });
    }

    let managerName = "Your accountant";
    let metadataWorkspaceId: string | null = null;

    if (supabaseServiceKey) {
      try {
        const { data: userData } = await supabase.auth.admin.getUserById(managerId);
        const managerUser = userData?.user;
        if (managerUser) {
          managerName =
            (managerUser.user_metadata?.full_name as string) ||
            (managerUser.user_metadata?.name as string) ||
            (managerUser.user_metadata?.display_name as string) ||
            managerUser.email?.split("@")[0] ||
            "Your accountant";
          metadataWorkspaceId = (managerUser.user_metadata?.workspace_id as string) || null;
        }
      } catch {
        // Fallback silently
      }
    }

    return NextResponse.json({
      valid: true,
      managerId,
      workspaceId: workspaceId || metadataWorkspaceId || "WS-00001",
      managerName,
      permanent: true,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Internal Server Error";
    console.error("Workspace code validation error:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
