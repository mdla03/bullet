// LOBSTR over WalletConnect v2, through the Stellar Wallets Kit module.
// lib/freighter.ts routes here while a LOBSTR address is stored.

import { Keypair, TransactionBuilder } from "@stellar/stellar-base";
import { clearUnlock } from "./unlock_cache";
import { sep53Digest } from "./walletconnect";

const KEY = "bullet:lobstr-address";
const APPROVAL_TIMEOUT_MS = 120_000;
const DISCONNECT_TIMEOUT_MS = 3_000;
const PASSPHRASE =
  process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015";
// FreighterGate matches this wording to offer a reconnect.
const LOST = "LOBSTR is not currently connected.";
// Deliberately not that wording: a reconnect here can only fail again.
export const DISCONNECTED = "LOBSTR was disconnected. Reload the page to connect again.";

// Off until it has run against a real LOBSTR wallet. While off, a stored
// address is ignored and every wallet call takes the Freighter path.
export const lobstrEnabled = () => process.env.NEXT_PUBLIC_LOBSTR_ENABLED === "1";

export const lobstrAddress = (): string | null =>
  !lobstrEnabled() || typeof localStorage === "undefined" ? null : localStorage.getItem(KEY);

// True while this page works with a LOBSTR account. When another tab disconnects
// it, a running flow must stop rather than carry on with Freighter.
let inUse = false;
export const usesLobstr = () => lobstrEnabled() && (inUse || !!lobstrAddress());

const short = (a: string) => `${a.slice(0, 4)}...${a.slice(-4)}`;

function forgetLobstr() {
  inUse = false;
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

/** The live session the kit will sign with for this address. The kit takes the
 * first path saved for an address without checking it, so paths whose session
 * is gone, expired or moved to other accounts are dropped here. */
async function findSession(address: string) {
  const wc = await getModule();
  const { wcSessionPaths } = await import("@creit.tech/stellar-wallets-kit/state");
  const sessions = await wc.getSessions();
  const sessionOf = ({ publicKey, topic }: { publicKey: string; topic: string }) =>
    sessions.find(
      (s) =>
        s.topic === topic &&
        s.expiry > Date.now() / 1000 &&
        s.namespaces.stellar?.accounts.some((a) => a.endsWith(`:${publicKey}`))
    );
  const paths = wcSessionPaths.value.filter(sessionOf);
  if (paths.length !== wcSessionPaths.value.length) wcSessionPaths.value = paths;
  const path = paths.find((p) => p.publicKey === address);
  return path && sessionOf(path);
}

/** End a session without waiting for it. The kit forgets it right away. */
async function drop(topic: string) {
  const wc = await getModule();
  wc.closeSession(topic).catch(() => {});
}

/** Show the QR code and wait for approval. Saves nothing. */
async function pair(): Promise<{ address: string; topic: string }> {
  const wc = await getModule();
  const { wcSessionPaths } = await import("@creit.tech/stellar-wallets-kit/state");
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
  // The kit returns only the address. The path it just added last has the topic.
  const approval = wc.getAddress().then(({ address }) => ({ address, topic: wcSessionPaths.value.at(-1)!.topic }));
  try {
    return await Promise.race([approval, abandoned]);
  } catch (e) {
    wc.modal.close().catch(() => {});
    // Approved after we gave up: nobody is waiting for that account any more.
    approval.then(({ topic }) => drop(topic)).catch(() => {});
    throw walletError(e, "LOBSTR");
  } finally {
    done = true;
    clearTimeout(timer);
    stop();
  }
}

/** Reuse the live session for `stored`, or pair again. With `only`, approving
 * any other account is refused and nothing saved changes. */
async function connect(stored: string | null, only?: string): Promise<string> {
  let address = stored;
  let session = stored ? await findSession(stored) : undefined;
  if (!address || !session) {
    const paired = await pair();
    address = only ?? paired.address;
    session = await findSession(address);
    if (!session) {
      await drop(paired.topic);
      throw new Error(
        `LOBSTR connected ${short(paired.address)}, but this page is using ${short(address)}. Switch LOBSTR to ${short(address)} and try again.`
      );
    }
  }
  // A wallet on the other network can still approve, with the wrong account.
  // Its session keeps that network, so the next try needs a new one.
  if (!session.namespaces.stellar.accounts.includes(`stellar:${TESTNET ? "testnet" : "pubnet"}:${address}`)) {
    await drop(session.topic);
    throw new Error(`LOBSTR is on another network. Switch it to ${NETWORK} and try again.`);
  }
  inUse = true;
  return address;
}

/** For the connect screen only: the user may approve any account. */
export async function lobstrConnect(): Promise<string> {
  const address = await connect(lobstrAddress());
  localStorage.setItem(KEY, address);
  return address;
}

/** The stored account, which must still be the one a flow started with. Another
 * tab can change or remove it at any time. */
function storedAddress(expected?: string): string {
  const address = lobstrAddress();
  if (!address) throw new Error(DISCONNECTED);
  if (expected && address !== expected)
    throw new Error(
      `LOBSTR is now connected to ${short(address)}, but this was started with ${short(expected)}. Reload the page and start again.`
    );
  return address;
}

/** For everything else: bring back the stored account, never a different one. */
export async function lobstrReconnect(expected?: string): Promise<string> {
  const address = storedAddress(expected);
  return connect(address, address);
}

async function closeSessions() {
  const wc = await getModule();
  const { wcSessionPaths } = await import("@creit.tech/stellar-wallets-kit/state");
  const topics = new Set(wcSessionPaths.value.map((p) => p.topic));
  await Promise.allSettled([...topics].map((topic) => wc.closeSession(topic)));
}

/** Forget LOBSTR at once, then end its session. Never rejects, and gives up on
 * the relay after DISCONNECT_TIMEOUT_MS. Loads nothing if LOBSTR isn't in use. */
export async function lobstrDisconnect(): Promise<void> {
  const connected = lobstrAddress();
  forgetLobstr();
  if (!connected) return;
  // Or the inbox would reopen for the old account.
  clearUnlock();
  await Promise.race([
    closeSessions().catch(() => {}),
    new Promise((r) => setTimeout(r, DISCONNECT_TIMEOUT_MS)),
  ]);
}

async function session(expected: string) {
  const address = storedAddress(expected);
  const live = await findSession(address);
  if (!live) throw new Error(LOST);
  return { wc: await getModule(), address, live };
}

const parseTx = (xdr: string, networkPassphrase: string) => {
  const tx = TransactionBuilder.fromXDR(xdr, networkPassphrase);
  return { tx, source: "source" in tx ? tx.source : tx.feeSource };
};

/** Signs with the account the transaction was built for, or not at all. */
export async function lobstrSignTransaction(xdr: string, networkPassphrase: string): Promise<string> {
  const { wc, address } = await session(parseTx(xdr, networkPassphrase).source);
  const { signedTxXdr } = await wc.signTransaction(xdr, { networkPassphrase, address }).catch((e) => {
    const error = walletError(e, "LOBSTR");
    // The prefix marks the wallet's own words, see isWalletMessage.
    throw isWalletMessage(error.message) ? error : new Error(`LOBSTR: ${error.message}`);
  });
  if (!signedTxXdr) throw new Error("LOBSTR returned no signed transaction.");
  const { tx, source } = parseTx(signedTxXdr, networkPassphrase);
  const key = Keypair.fromPublicKey(address);
  if (source !== address || !tx.signatures.some((s) => key.verify(tx.hash(), s.signature())))
    throw new Error(`LOBSTR signed with a different account. Switch LOBSTR to ${short(address)} and try again.`);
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

export async function lobstrSignMessage(message: string, expected: string): Promise<string> {
  const { wc, address, live } = await session(expected);
  if (!live.namespaces.stellar.methods.includes("stellar_signMessage"))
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
