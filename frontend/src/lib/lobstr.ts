// LOBSTR over WalletConnect v2, through the Stellar Wallets Kit module.
// lib/freighter.ts routes here while a LOBSTR address is stored.

import { Keypair } from "@stellar/stellar-base";
import { sep53Digest } from "./walletconnect";

const KEY = "bullet:lobstr-address";
const APPROVAL_TIMEOUT_MS = 120_000;
const PASSPHRASE =
  process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015";
// FreighterGate matches this wording to offer a reconnect.
const LOST = "LOBSTR is not currently connected.";

export const lobstrAddress = (): string | null =>
  typeof localStorage === "undefined" ? null : localStorage.getItem(KEY);

export function forgetLobstr() {
  if (typeof localStorage !== "undefined") localStorage.removeItem(KEY);
}

async function load() {
  const projectId = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID;
  if (!projectId) throw new Error("LOBSTR connections aren't configured on this deployment.");
  const { StellarWalletsKit, Networks } = await import("@creit.tech/stellar-wallets-kit");
  const { WalletConnectModule, WalletConnectTargetChain } = await import(
    "@creit.tech/stellar-wallets-kit/modules/wallet-connect"
  );
  const testnet = PASSPHRASE.includes("Test SDF");
  const wc = new WalletConnectModule({
    projectId,
    metadata: {
      name: "Bullet",
      description: "Private payments on Stellar.",
      url: window.location.origin,
      icons: [`${window.location.origin}/logomark.svg`],
    },
    allowedChains: [testnet ? WalletConnectTargetChain.TESTNET : WalletConnectTargetChain.PUBLIC],
  });
  // init also starts the kit's persistence, which keeps sessions across reloads.
  StellarWalletsKit.init({ network: testnet ? Networks.TESTNET : Networks.PUBLIC, modules: [wc] });
  // The module starts its client without awaiting it.
  for (let i = 0; !(await wc.isAvailable()); i++) {
    if (i === 100) throw new Error("Couldn't start WalletConnect. Try again.");
    await new Promise((r) => setTimeout(r, 100));
  }
  return wc;
}

let modulePromise: ReturnType<typeof load> | null = null;
const getModule = () =>
  (modulePromise ??= load().catch((e) => {
    modulePromise = null;
    throw e;
  }));

async function hasSession(address: string): Promise<boolean> {
  const wc = await getModule();
  const { wcSessionPaths } = await import("@creit.tech/stellar-wallets-kit/state");
  const live = new Set((await wc.getSessions()).map((s) => s.topic));
  return wcSessionPaths.value.some((p) => p.publicKey === address && live.has(p.topic));
}

/** Reuse the live session, or show the QR code and wait for approval. */
export async function lobstrConnect(): Promise<string> {
  const stored = lobstrAddress();
  if (stored && (await hasSession(stored))) return stored;
  const wc = await getModule();
  let done = false;
  let stop = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  // approval() never settles when the QR modal is closed, so watch for that.
  const abandoned = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("LOBSTR didn't confirm the connection.")), APPROVAL_TIMEOUT_MS);
    let opened = false;
    stop = wc.modal.subscribeState(({ open }) => {
      if (open) opened = true;
      else if (opened) setTimeout(() => !done && reject(new Error("Connection cancelled.")), 1000);
    });
  });
  try {
    const { address } = await Promise.race([wc.getAddress(), abandoned]);
    localStorage.setItem(KEY, address);
    return address;
  } finally {
    done = true;
    clearTimeout(timer);
    stop();
  }
}

async function session(): Promise<{ wc: Awaited<ReturnType<typeof load>>; address: string }> {
  const address = lobstrAddress();
  if (!address || !(await hasSession(address))) throw new Error(LOST);
  return { wc: await getModule(), address };
}

export async function lobstrSignTransaction(xdr: string, networkPassphrase: string): Promise<string> {
  const { wc, address } = await session();
  const { signedTxXdr } = await wc.signTransaction(xdr, { networkPassphrase, address });
  if (!signedTxXdr) throw new Error("LOBSTR returned no signed transaction.");
  return signedTxXdr;
}

/** The first 32 bytes of this signature are the user's Bullet key seed, so
 * refuse one that doesn't verify as SEP-53 (see wcSignMessage). */
export function checkSignature(message: string, address: string, signature: string): string {
  const sig = Buffer.from(signature ?? "", "base64");
  if (!Keypair.fromPublicKey(address).verify(sep53Digest(message), sig))
    throw new Error("LOBSTR's signature didn't match the SEP-53 format, so your Bullet key can't be derived.");
  return signature;
}

export async function lobstrSignMessage(message: string): Promise<string> {
  const { wc, address } = await session();
  let signed: string;
  try {
    ({ signedMessage: signed } = await wc.signMessage(message, { networkPassphrase: PASSPHRASE, address }));
  } catch {
    throw new Error(
      "LOBSTR didn't sign the message. Unlocking and registering need message signing, which LOBSTR may not support. Use Freighter for those."
    );
  }
  return checkSignature(message, address, signed);
}
