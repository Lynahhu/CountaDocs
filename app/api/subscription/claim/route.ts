import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { getManagerSessionState, getSessionIdFromAccessToken, isManagerEmailAllowed } from "@/lib/manager-auth-server";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import {
  CHECKOUT_CLAIM_COOKIE_NAME,
  CHECKOUT_CLAIM_COOKIE_PATH,
  hashCheckoutClaimToken,
  isValidCheckoutClaimToken,
} from "@/lib/checkout-claim";

function getClaimCookie(request: Request) {
  const cookies = request.headers.get("cookie")?.split(";") ?? [];
  const prefix = `${CHECKOUT_CLAIM_COOKIE_NAME}=`;
  const cookie = cookies.map((part) => part.trim()).find((part) => part.startsWith(prefix));
  return cookie?.slice(prefix.length) ?? null;
}

function clearClaimCookie(response: NextResponse) {
  response.cookies.set(CHECKOUT_CLAIM_COOKIE_NAME, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: CHECKOUT_CLAIM_COOKIE_PATH,
    maxAge: 0,
  });
  return response;
}

export async function POST(request: Request) {
  try {
    const ip = getClientIp(request);
    const ipLimit = checkRateLimit("subscription-claim-ip", ip, 30, 15 * 60 * 1000);
    if (!ipLimit.allowed) {
      return NextResponse.json(
        { error: "Too many plan-claim attempts. Please try again later." },
        { status: 429, headers: { "Retry-After": String(ipLimit.retryAfterSeconds) } },
      );
    }

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !supabaseAnonKey || !serviceRoleKey) {
      return NextResponse.json({ error: "Subscription claiming is not configured" }, { status: 500 });
    }

    const accessToken = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    if (!accessToken) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    const authClient = createClient(supabaseUrl, supabaseAnonKey, {
      auth: { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false },
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
    });
    const { data: { user }, error: authError } = await authClient.auth.getUser(accessToken);
    if (authError || !user?.email) {
      return NextResponse.json({ error: "A verified email account is required to claim a plan" }, { status: 401 });
    }

    const userLimit = checkRateLimit("subscription-claim-user", user.id, 30, 15 * 60 * 1000);
    if (!userLimit.allowed) {
      return NextResponse.json(
        { error: "Too many plan-claim attempts. Please try again later." },
        { status: 429, headers: { "Retry-After": String(userLimit.retryAfterSeconds) } },
      );
    }

    const token = getClaimCookie(request);
    if (!isValidCheckoutClaimToken(token)) {
      return NextResponse.json({ error: "No pending paid checkout was found in this browser" }, { status: 404 });
    }

    const email = user.email.trim().toLowerCase();
    const tokenHash = hashCheckoutClaimToken(token);
    const adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false },
    });
    const { allowed, error: allowlistError } = await isManagerEmailAllowed(adminClient, email);
    if (allowlistError) {
      console.error("Could not verify manager access before claiming a subscription:", allowlistError);
      return NextResponse.json({ error: "Could not verify manager access" }, { status: 500 });
    }
    if (!allowed) {
      return NextResponse.json({ error: "This email is not authorized for manager access" }, { status: 403 });
    }

    const managerSession = await getManagerSessionState(
      adminClient,
      user.id,
      getSessionIdFromAccessToken(accessToken),
    );
    if (managerSession.error) {
      console.error("Could not verify manager session before claiming a subscription:", managerSession.error);
      return NextResponse.json({ error: "Could not verify the manager session" }, { status: 500 });
    }
    if (!managerSession.active) {
      return NextResponse.json({ error: "This manager session expired or was revoked. Verify your email again." }, { status: 401 });
    }

    const now = new Date().toISOString();
    const { data: claimedRecord, error: claimError } = await adminClient
      .from("workspace_subscriptions")
      .update({ email })
      .eq("claim_token_hash", tokenHash)
      .is("email", null)
      .eq("is_active", true)
      .gt("expires_at", now)
      .select("plan, expires_at")
      .maybeSingle();

    if (claimError) {
      console.error("Could not claim the verified subscription:", claimError);
      return NextResponse.json({ error: "Could not link the verified payment to this account" }, { status: 500 });
    }

    if (claimedRecord) {
      return clearClaimCookie(NextResponse.json({
        claimed: true,
        plan: claimedRecord.plan,
        expiresAt: claimedRecord.expires_at,
      }));
    }

    const { data: existingRecord, error: lookupError } = await adminClient
      .from("workspace_subscriptions")
      .select("email, plan, is_active, expires_at")
      .eq("claim_token_hash", tokenHash)
      .maybeSingle();

    if (lookupError) {
      console.error("Could not look up the verified subscription claim:", lookupError);
      return NextResponse.json({ error: "Could not verify the payment claim" }, { status: 500 });
    }

    if (!existingRecord) {
      return NextResponse.json({ pending: true }, { status: 202 });
    }

    if (existingRecord.email && existingRecord.email.toLowerCase() === email && existingRecord.is_active && existingRecord.expires_at > now) {
      return clearClaimCookie(NextResponse.json({
        claimed: true,
        plan: existingRecord.plan,
        expiresAt: existingRecord.expires_at,
      }));
    }

    if (existingRecord.email) {
      return clearClaimCookie(NextResponse.json(
        { error: "This checkout has already been linked to another account" },
        { status: 409 },
      ));
    }

    if (!existingRecord.is_active || existingRecord.expires_at <= now) {
      return clearClaimCookie(NextResponse.json(
        { error: "This paid checkout has expired and cannot be linked" },
        { status: 410 },
      ));
    }

    return NextResponse.json({ pending: true }, { status: 202 });
  } catch (error: unknown) {
    console.error("Subscription claim error:", error);
    return NextResponse.json({ error: "Could not link the verified payment to this account" }, { status: 500 });
  }
}
