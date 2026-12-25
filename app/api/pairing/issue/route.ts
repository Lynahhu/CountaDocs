import { randomBytes } from "node:crypto";
import QRCode from "qrcode";
import { getWorkspaceTeamContext } from "@/lib/workspace-team-server";
import { resolveTrustedOrigin } from "@/lib/security";
import { pairingTokens, prunePairingTokens } from "@/lib/pairing-tokens";

export async function POST(request: Request) {
  const auth = await getWorkspaceTeamContext(request, true);
  if ("response" in auth) return auth.response;

  prunePairingTokens();
  const token = randomBytes(32).toString("base64url");
  pairingTokens.set(token, {
    managerId: auth.context.managerId,
    expiresAt: Date.now() + 60_000,
    used: false,
  });

  const link = new URL("/pairing", resolveTrustedOrigin(request));
  link.hash = new URLSearchParams({ token }).toString();
  const qrCode = await QRCode.toDataURL(link.toString(), {
    width: 512,
    margin: 2,
    errorCorrectionLevel: "M",
  });

  return Response.json(
    { data: { link: link.toString(), qrCode, expiresInSeconds: 60 } },
    { headers: { "Cache-Control": "no-store" } },
  );
}
