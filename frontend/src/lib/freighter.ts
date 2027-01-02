// One wallet interface for both Freighter builds and LOBSTR. Every caller uses
// these functions and never picks a transport itself. LOBSTR (lib/lobstr.ts) is
// used while the user has it connected; the freighter* names predate it.
//
// @stellar/freighter-api only speaks to the browser extension: it posts a
// FREIGHTER_EXTERNAL_MSG_REQUEST on window and waits for the content script to
// answer. Freighter's mobile app has no content script, so nothing ever
// replies and every call hangs until the timeout below. All the mobile app
// injects is a marker object, so detect it and route to WalletConnect
// (lib/walletconnect.ts) instead.

import { isWalletMessage, lobstrAddress, usesLobstr, walletError } from "./lobstr";

const TIMEOUT_MS = 15_000;
const PASSPHRASE =
  process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015";

declare global {
  interface Window {
    stellar?: { provider?: string; platform?: string };
  }
}

/** True inside the Freighter mobile app's in-app browser. */
export function isFreighterMobileBrowser(): boolean {
  return typeof window !== "undefined" && window.stellar?.platform === "mobile";
}

/** A cancel reads as one; anything else keeps the wallet's own words. */
function freighterError(err: unknown): Error {
  const error = walletError(err, "Freighter");
  return isWalletMessage(error.message) ? error : new Error(`Freighter: ${error.message}`);
}

const mobileFail = (e: unknown): never => {
  throw walletError(e, "Freighter");
};

/** The extension signs for whichever network it is set to, so check first.
 * A build that can't report its network is let through. */
async function assertNetwork(): Promise<void> {
  const { getNetworkDetails } = await import("@stellar/freighter-api");
  const res = await withTimeout(getNetworkDetails(), 3_000, "Freighter network").catch(() => null);
  if (res?.networkPassphrase && res.networkPassphrase !== PASSPHRASE) {
    const name = PASSPHRASE.includes("Test SDF") ? "Testnet" : "Mainnet";
    throw new Error(`Freighter is on another network. Switch it to ${name} and try again.`);
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(
        () =>
          reject(
            new Error(
              `${label} timed out. Make sure the Freighter extension is installed and unlocked, then try again.`
            )
          ),
        ms
      )
    ),
  ]);
}

export async function freighterRequestAccess(): Promise<{ address: string }> {
  // Even if another tab disconnected it: a retry must not pay from Freighter.
  if (usesLobstr()) {
    const { lobstrReconnect } = await import("./lobstr");
    return { address: await lobstrReconnect() };
  }
  if (isFreighterMobileBrowser()) {
    const { wcConnect } = await import("@/lib/walletconnect");
    return { address: await wcConnect().catch(mobileFail) };
  }
  const { requestAccess } = await import("@stellar/freighter-api");
  const res = await withTimeout(requestAccess(), TIMEOUT_MS, "Freighter connect");
  if ("error" in res && res.error) throw freighterError(res.error);
  await assertNetwork();
  return { address: res.address };
}

export type FreighterAccess = "ready" | "needs-connect" | "not-installed";

/** Whether this site can use Freighter right now. isConnected answers within
 * 2 s even with no extension, but isAllowed would wait forever, so it only
 * runs once the extension has answered. The mobile in-app browser has no
 * grant to check (WalletConnect pairs on connect), so it is always ready. */
export async function freighterAccessState(): Promise<FreighterAccess> {
  if (lobstrAddress()) return "ready";
  if (isFreighterMobileBrowser()) return "ready";
  try {
    const { isConnected, isAllowed } = await import("@stellar/freighter-api");
    if (!(await isConnected()).isConnected) return "not-installed";
    const res = await withTimeout(isAllowed(), 3_000, "Freighter access");
    return res.isAllowed ? "ready" : "needs-connect";
  } catch {
    return "needs-connect";
  }
}

/** Opens the connect popup if the grant is gone. Call before anything slow so
 * the popup comes from the user's click, and again right before signing.
 * `address` is the account the flow is for, null if unknown. Only LOBSTR
 * checks it. */
export async function freighterEnsureAccess(address: string | null): Promise<void> {
  // A dead LOBSTR session reconnects here, before any slow work.
  if (usesLobstr()) {
    const { lobstrReconnect } = await import("./lobstr");
    await lobstrReconnect(address ?? undefined);
    return;
  }
  if ((await freighterAccessState()) !== "ready") {
    await freighterRequestAccess();
    return;
  }
  if (!isFreighterMobileBrowser()) await assertNetwork();
}

/** Returns the address ONLY if this site is already whitelisted in Freighter.
 * Does not trigger the connect popup. Returns null on any error. */
export async function freighterGetAddressIfAllowed(): Promise<string | null> {
  const lobstr = lobstrAddress();
  if (lobstr) return lobstr;
  if (isFreighterMobileBrowser()) return null;
  try {
    const { getAddress } = await import("@stellar/freighter-api");
    const res = await withTimeout(getAddress(), 3_000, "Freighter address");
    if ("error" in res && res.error) return null;
    return res.address || null;
  } catch {
    return null;
  }
}

export async function freighterSignTransaction(
  xdr: string,
  networkPassphrase: string
): Promise<string> {
  if (usesLobstr()) {
    const { lobstrSignTransaction } = await import("./lobstr");
    return lobstrSignTransaction(xdr, networkPassphrase);
  }
  await freighterEnsureAccess(null);
  if (isFreighterMobileBrowser()) {
    const { wcSignTransaction } = await import("@/lib/walletconnect");
    return wcSignTransaction(xdr, networkPassphrase).catch(mobileFail);
  }
  const { signTransaction } = await import("@stellar/freighter-api");
  const res = await withTimeout(
    signTransaction(xdr, { networkPassphrase }),
    TIMEOUT_MS,
    "Freighter signing"
  );
  if ("error" in res) throw freighterError(res.error);
  return res.signedTxXdr;
}

export async function freighterSignMessage(
  message: string,
  address: string
): Promise<string | Buffer> {
  if (usesLobstr()) {
    const { lobstrSignMessage } = await import("./lobstr");
    return lobstrSignMessage(message, address);
  }
  await freighterEnsureAccess(null);
  if (isFreighterMobileBrowser()) {
    const { wcSignMessage } = await import("@/lib/walletconnect");
    return wcSignMessage(message, address).catch(mobileFail);
  }
  const { signMessage } = await import("@stellar/freighter-api");
  const res = await withTimeout(
    signMessage(message, { address }),
    TIMEOUT_MS,
    "Freighter signing"
  );
  if (res.error || !res.signedMessage) throw freighterError(res.error ?? "signature rejected");
  return res.signedMessage as string | Buffer;
}
