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

// Off until it has run against a real LOBSTR wallet. While off, a stored
// address is ignored and every wallet call takes the Freighter path.
export const lobstrEnabled = () => process.env.NEXT_PUBLIC_LOBSTR_ENABLED === "1";

export const lobstrAddress = (): string | null =>
  !lobstrEnabled() || typeof localStorage === "undefined" ? null : localStorage.getItem(KEY);

export function forgetLobstr() {
  if (typeof localStorage !== "undefined") localStorage.removeItem(KEY);
}

const TESTNET = PASSPHRASE.includes("Test SDF");
const NETWORK = TESTNET ? "Testnet" : "Mainnet";

const CANCELLED = "You cancelled the request";

/** Wallets reject with strings or plain objects. Return one readable Error. */
export function walletError(e: unknown, wallet: "Freighter" | "LOBSTR"): Error {
  const { code, message } = (typeof e === "object" && e ? e : {}) as { code?: unknown; message?: unknown };
  const text = typeof message === "string" ? message : String(e);
  // WalletConnect 5100: unsupported chains. 5101: unsupported methods.
  if (code === 5100 || /(unsupported|rejected) chains/i.test(text))
    return new Error(`${wallet} didn't offer a ${NETWORK} account. Switch it to ${NETWORK} and try again.`);
  if (code === 5101 || /(unsupported|rejected) methods/i.test(text))
    return new Error(`${wallet} can't sign for this site. Use a different wallet.`);
  // Freighter -4 and WalletConnect 5000: the user said no.
  if (code === -4 || code === 5000 || /reject|declin|denied/i.test(text))
    return new Error(`${CANCELLED} in ${wallet}.`);
  return e instanceof Error ? e : new Error(text);
}

/** True for lines written for the user, which chain error rewriting must keep. */
export const isWalletMessage = (message: string) =>
  message.startsWith(CANCELLED) || /^(Freighter|LOBSTR)\b/.test(message);

async function load() {
  const projectId = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID;
  if (!projectId) throw new Error("LOBSTR connections aren't configured on this deployment.");
  const { StellarWalletsKit, Networks } = await import("@creit.tech/stellar-wallets-kit");
  const { WalletConnectModule, WalletConnectTargetChain } = await import(
    "@creit.tech/stellar-wallets-kit/modules/wallet-connect"
  );
  const wc = new WalletConnectModule({
    projectId,
    metadata: {
      name: "Bullet",
      description: "Private payments on Stellar.",
      url: window.location.origin,
      icons: [`${window.location.origin}/logomark.svg`],
    },
    allowedChains: [TESTNET ? WalletConnectTargetChain.TESTNET : WalletConnectTargetChain.PUBLIC],
    // Keep usage telemetry down. AppKit sends some events anyway, see next.config.ts.
    signClientOptions: { telemetryEnabled: false },
    // The type asks for a full config, but the kit merges this over its own.
    appKitOptions: { features: { analytics: false } } as never,
  });
  // init also starts the kit's persistence, which keeps sessions across reloads.
  StellarWalletsKit.init({ network: TESTNET ? Networks.TESTNET : Networks.PUBLIC, modules: [wc] });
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

async function findSession(address: string) {
  const wc = await getModule();
  const { wcSessionPaths } = await import("@creit.tech/stellar-wallets-kit/state");
  const topics = new Set(wcSessionPaths.value.filter((p) => p.publicKey === address).map((p) => p.topic));
  return (await wc.getSessions()).find((s) => topics.has(s.topic));
}

/** A wallet on the other network can still approve, with the wrong account. */
async function checkNetwork(address: string) {
  const accounts = (await findSession(address))?.namespaces?.stellar?.accounts;
  if (accounts && !accounts.includes(`stellar:${TESTNET ? "testnet" : "pubnet"}:${address}`)) {
    forgetLobstr();
    throw new Error(`LOBSTR is on another network. Switch it to ${NETWORK} and try again.`);
  }
}

/** Reuse the live session, or show the QR code and wait for approval. */
export async function lobstrConnect(): Promise<string> {
  const stored = lobstrAddress();
  if (stored && (await findSession(stored))) {
    await checkNetwork(stored);
    return stored;
  }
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
    const { address } = await Promise.race([wc.getAddress(), abandoned]).catch((e) => {
      throw walletError(e, "LOBSTR");
    });
    await checkNetwork(address);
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
  if (!address || !(await findSession(address))) throw new Error(LOST);
  return { wc: await getModule(), address };
}

export async function lobstrSignTransaction(xdr: string, networkPassphrase: string): Promise<string> {
  const { wc, address } = await session();
  const { signedTxXdr } = await wc.signTransaction(xdr, { networkPassphrase, address }).catch((e) => {
    const error = walletError(e, "LOBSTR");
    // The prefix marks the wallet's own words, see isWalletMessage.
    throw isWalletMessage(error.message) ? error : new Error(`LOBSTR: ${error.message}`);
  });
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
  const methods = (await findSession(address))?.namespaces?.stellar?.methods;
  if (methods && !methods.includes("stellar_signMessage"))
    throw new Error(
      "LOBSTR didn't allow message signing, which unlocking and registering need. Use Freighter for those."
    );
  let signed: string;
  try {
    ({ signedMessage: signed } = await wc.signMessage(message, { networkPassphrase: PASSPHRASE, address }));
  } catch (e) {
    const error = walletError(e, "LOBSTR");
    if (error.message.startsWith(CANCELLED)) throw error;
    throw new Error(
      "LOBSTR didn't sign the message. Unlocking and registering need message signing, which LOBSTR may not support. Use Freighter for those."
    );
  }
  return checkSignature(message, address, signed);
}
