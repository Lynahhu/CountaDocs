type PairingToken = {
  managerId: string;
  expiresAt: number;
  used: boolean;
};

const globalPairingTokens = globalThis as typeof globalThis & {
  __countaPairingTokens?: Map<string, PairingToken>;
};

export const pairingTokens =
  globalPairingTokens.__countaPairingTokens ?? new Map<string, PairingToken>();

globalPairingTokens.__countaPairingTokens = pairingTokens;

export function prunePairingTokens(now = Date.now()) {
  for (const [token, pairing] of pairingTokens) {
    if (pairing.used || pairing.expiresAt <= now) pairingTokens.delete(token);
  }
}
