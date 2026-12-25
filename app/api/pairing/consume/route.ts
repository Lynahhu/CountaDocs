import { pairingTokens, prunePairingTokens } from "@/lib/pairing-tokens";

export async function POST(request: Request) {
  prunePairingTokens();
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  const token = payload && typeof payload === "object" && "token" in payload
    ? (payload as { token?: unknown }).token
    : undefined;
  if (typeof token !== "string" || token.length < 20) {
    return Response.json({ error: "Invalid pairing token." }, { status: 400 });
  }

  const pairing = pairingTokens.get(token);
  if (!pairing || pairing.used || pairing.expiresAt <= Date.now()) {
    pairingTokens.delete(token);
    return Response.json({ error: "Pairing link is invalid or expired." }, { status: 410 });
  }

  pairing.used = true;
  pairingTokens.delete(token);
  return Response.json(
    { data: { managerId: pairing.managerId } },
    { headers: { "Cache-Control": "no-store" } },
  );
}
