// Register a passkey smart account as the signed-in user's wallet: get the
// account, derive its Bullet key, prove control, then link it.
import {
  connectPasskeyWallet,
  createPasskeyWallet,
  signPasskeyLink,
  type PasskeyWallet,
} from "./passkey_wallet";
import { derivePasskeySeedHex } from "./passkey_keys";
import { deriveBulletPubKey } from "./register";

export interface PasskeyLinkDeps {
  create: (userName: string) => Promise<PasskeyWallet>;
  connect: () => Promise<PasskeyWallet>;
  seed: (credentialId: string) => Promise<string>;
  sign: typeof signPasskeyLink;
  post: (path: string, init: RequestInit) => Promise<Response>;
}

const real: Omit<PasskeyLinkDeps, "post"> = {
  create: (userName) => createPasskeyWallet(userName),
  connect: () => connectPasskeyWallet(),
  seed: (credentialId) => derivePasskeySeedHex(credentialId),
  sign: signPasskeyLink,
};

export async function linkPasskeyWallet(
  { mode, userId, userName }: { mode: "create" | "existing"; userId: string; userName: string },
  post: PasskeyLinkDeps["post"],
  deps: Omit<PasskeyLinkDeps, "post"> = real
): Promise<void> {
  const wallet = mode === "create" ? await deps.create(userName) : await deps.connect();
  const zeekPayPubKey = deriveBulletPubKey(await deps.seed(wallet.credentialId));
  const assertion = await deps.sign(userId, wallet, zeekPayPubKey);
  const res = await post("/wallet/link", {
    method: "POST",
    body: JSON.stringify({ stellarAddress: wallet.contractId, zeekPayPubKey, assertion }),
  });
  if (!res.ok) {
    const raw = await res.text();
    const body = raw.startsWith("{") ? (JSON.parse(raw) as { detail?: string; error?: string }) : {};
    throw new Error(body.detail ?? body.error ?? `Link failed (${res.status}).`);
  }
}
