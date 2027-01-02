// LOBSTR flows against a stand-in for Stellar Wallets Kit. No relay, no phone:
// this checks our routing and session handling, not what LOBSTR itself does.
import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { Account, BASE_FEE, Keypair, Networks, TransactionBuilder } from "@stellar/stellar-base";
import { sep53Digest } from "./walletconnect";

const KEY = "bullet:lobstr-address";
const me = Keypair.random();
const other = Keypair.random();
const short = (k: Keypair) => `${k.publicKey().slice(0, 4)}...${k.publicKey().slice(-4)}`;
const PASS = Networks.TESTNET;
const txOf = (k: Keypair) =>
  new TransactionBuilder(new Account(k.publicKey(), "1"), { fee: BASE_FEE, networkPassphrase: PASS })
    .setTimeout(60)
    .build()
    .toXDR();
const XDR = txOf(me);

process.env.NEXT_PUBLIC_LOBSTR_ENABLED = "1";

const storage = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  },
  window: { location: { origin: "http://localhost:3000" } },
});
process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID = "test";

const paths = { value: [] as { publicKey: string; topic: string }[] };
let live: string[] = [];
let expiry = Infinity;
let signer = me;
let moduleLoads = 0;
let modalCloses = 0;
let closed: string[] = [];
let closeSession: (topic: string) => Promise<void>;
let account = `stellar:testnet:${me.publicKey()}`;
let methods = ["stellar_signXDR", "stellar_signMessage"];
let modal: (s: { open: boolean }) => void = () => {};
const calls: unknown[][] = [];
let getAddress: () => Promise<{ address: string }>;
let signMessage: (m: string) => Promise<{ signedMessage: string }>;

let swapped: string | undefined;
let rejection: { code: number; message: string } | undefined;

class WalletConnectModule {
  modal = {
    subscribeState: (fn: typeof modal) => {
      modal = fn;
      return () => {};
    },
    close: async () => void modalCloses++,
  };
  isAvailable = async () => true;
  getSessions = async () =>
    live.map((topic) => ({
      topic,
      expiry,
      namespaces: {
        stellar: {
          accounts: topic.startsWith("other") ? [`stellar:testnet:${other.publicKey()}`] : [account],
          methods,
        },
      },
    }));
  closeSession = async (topic: string) => {
    closed.push(topic);
    paths.value = paths.value.filter((p) => p.topic !== topic);
    live = live.filter((t) => t !== topic);
    return closeSession(topic);
  };
  getAddress = () => getAddress();
  signMessage = (m: string) => signMessage(m);
  signTransaction = async (xdr: string, opts: unknown) => {
    calls.push([xdr, opts]);
    if (rejection) throw rejection;
    const tx = TransactionBuilder.fromXDR(swapped ?? xdr, PASS);
    tx.sign(signer);
    return { signedTxXdr: tx.toXDR() };
  };
}

mock.module("@creit.tech/stellar-wallets-kit", {
  namedExports: { StellarWalletsKit: { init: () => void moduleLoads++ }, Networks: { TESTNET: "t", PUBLIC: "p" } },
});
mock.module("@creit.tech/stellar-wallets-kit/modules/wallet-connect", {
  namedExports: { WalletConnectModule, WalletConnectTargetChain: { TESTNET: "t", PUBLIC: "p" } },
});
mock.module("@creit.tech/stellar-wallets-kit/state", { namedExports: { wcSessionPaths: paths } });

/** What the kit does when `who` approves. */
const approve = (who: Keypair, topic: string) => {
  paths.value = [...paths.value, { publicKey: who.publicKey(), topic }];
  live.push(topic);
  return { address: who.publicKey() };
};

const connected = () => {
  storage.set(KEY, me.publicKey());
  paths.value = [{ publicKey: me.publicKey(), topic: "a" }];
  live = ["a"];
};

beforeEach(() => {
  storage.clear();
  paths.value = [];
  live = [];
  calls.length = 0;
  rejection = undefined;
  swapped = undefined;
  expiry = Infinity;
  signer = me;
  modalCloses = 0;
  closed = [];
  closeSession = async () => {};
  account = `stellar:testnet:${me.publicKey()}`;
  methods = ["stellar_signXDR", "stellar_signMessage"];
  getAddress = async () => approve(me, "new");
  signMessage = async (m) => ({ signedMessage: me.sign(sep53Digest(m)).toString("base64") });
});

test("disconnecting without LOBSTR in use loads nothing", async () => {
  const { lobstrDisconnect } = await import("./lobstr");
  await lobstrDisconnect();
  assert.equal(moduleLoads, 0);
  connected();
  await lobstrDisconnect();
  assert.equal(moduleLoads, 1);
});

test("connect stores the approved address", async () => {
  const { lobstrConnect } = await import("./lobstr");
  assert.equal(await lobstrConnect(), me.publicKey());
  assert.equal(storage.get(KEY), me.publicKey());
});

test("connect reuses a live session without asking again", async () => {
  const { lobstrConnect } = await import("./lobstr");
  connected();
  getAddress = async () => assert.fail("opened a new approval");
  assert.equal(await lobstrConnect(), me.publicKey());
});

test("closing the QR code cancels the connect", async () => {
  const { lobstrConnect } = await import("./lobstr");
  getAddress = () => {
    queueMicrotask(() => {
      modal({ open: true });
      modal({ open: false });
    });
    return new Promise(() => {});
  };
  await assert.rejects(lobstrConnect(), /Connection cancelled/);
  assert.equal(storage.get(KEY), undefined);
});

test("signing goes to LOBSTR with the passphrase and connected address", async () => {
  const { freighterSignTransaction } = await import("./freighter");
  connected();
  const signed = TransactionBuilder.fromXDR(await freighterSignTransaction(XDR, PASS), PASS);
  assert.ok(me.verify(signed.hash(), signed.signatures[0].signature()));
  assert.deepEqual(calls, [[XDR, { networkPassphrase: PASS, address: me.publicKey() }]]);
});

test("a dead session refuses to sign and offers a reconnect", async () => {
  const { lobstrSignTransaction } = await import("./lobstr");
  const { isFreighterAccessLost } = await import("../components/FreighterGate");
  connected();
  live = [];
  await assert.rejects(lobstrSignTransaction(XDR, PASS), (e: Error) => isFreighterAccessLost(e.message));
  assert.equal(calls.length, 0);
});

test("message signing returns a verified SEP-53 signature", async () => {
  const { freighterSignMessage } = await import("./freighter");
  connected();
  const sig = await freighterSignMessage("hello", me.publicKey());
  assert.ok(me.verify(sep53Digest("hello"), Buffer.from(sig as string, "base64")));
});

test("a wallet without message signing gets the Freighter hint", async () => {
  const { lobstrSignMessage } = await import("./lobstr");
  connected();
  signMessage = async () => {
    throw { code: -32601, message: "Method not found" };
  };
  await assert.rejects(lobstrSignMessage("hello", me.publicKey()), /Use Freighter/);
});

const REJECTED = { code: 5000, message: "User rejected." };
const CANCELLED = /^Error: You cancelled the request in LOBSTR\.$/;

test("a request rejected in the wallet reads as a cancel", async () => {
  const { lobstrConnect, lobstrSignMessage, lobstrSignTransaction } = await import("./lobstr");
  getAddress = async () => {
    throw REJECTED;
  };
  await assert.rejects(lobstrConnect(), CANCELLED);
  connected();
  rejection = REJECTED;
  await assert.rejects(lobstrSignTransaction(XDR, PASS), CANCELLED);
  signMessage = async () => {
    throw REJECTED;
  };
  await assert.rejects(lobstrSignMessage("hello", me.publicKey()), CANCELLED);
});

test("a wallet without a testnet account is refused", async () => {
  const { lobstrConnect } = await import("./lobstr");
  account = `stellar:pubnet:${me.publicKey()}`;
  await assert.rejects(lobstrConnect(), /another network. Switch it to Testnet/);
  assert.equal(storage.get(KEY), undefined);
  getAddress = async () => {
    throw { code: 5100, message: "Unsupported chains." };
  };
  await assert.rejects(lobstrConnect(), /didn't offer a Testnet account/);
});

test("a session without message signing is not asked to sign one", async () => {
  const { lobstrSignMessage } = await import("./lobstr");
  connected();
  methods = ["stellar_signXDR"];
  signMessage = async () => assert.fail("asked anyway");
  await assert.rejects(lobstrSignMessage("hello", me.publicKey()), /didn't allow message signing/);
});

test("a signature that is not SEP-53 is refused", async () => {
  const { lobstrSignMessage } = await import("./lobstr");
  connected();
  signMessage = async (m) => ({ signedMessage: me.sign(Buffer.from(m)).toString("base64") });
  await assert.rejects(lobstrSignMessage("hello", me.publicKey()), /didn't match the SEP-53 format/);
});

test("a reused session on the other network is refused and ended", async () => {
  const { lobstrConnect } = await import("./lobstr");
  connected();
  account = `stellar:pubnet:${me.publicKey()}`;
  getAddress = async () => assert.fail("opened a new approval");
  await assert.rejects(lobstrConnect(), /another network. Switch it to Testnet/);
  // Forgetting the address would send the next payment to Freighter.
  assert.equal(storage.get(KEY), me.publicKey());
  assert.deepEqual(closed, ["a"]);
});

test("a wallet error while signing reads as the wallet's, not the network's", async () => {
  const { lobstrSignTransaction } = await import("./lobstr");
  const { humanizeChainError } = await import("./chain_errors");
  connected();
  rejection = { code: -32000, message: "Request expired. Please try again." };
  const error = await lobstrSignTransaction(XDR, PASS).then(assert.fail, (e: Error) => e);
  assert.equal(humanizeChainError(error.message, "XLM"), "LOBSTR: Request expired. Please try again.");
});

test("a flow whose session died reconnects to its own account only", async () => {
  const { freighterEnsureAccess, freighterRequestAccess } = await import("./freighter");
  for (const reconnect of [freighterRequestAccess, () => freighterEnsureAccess(null)]) {
    connected();
    live = [];
    closed = [];
    getAddress = async () => approve(other, "other");
    await assert.rejects(reconnect(), (e: Error) =>
      e.message.startsWith(`LOBSTR connected ${short(other)}, but this page is using ${short(me)}.`)
    );
    assert.equal(storage.get(KEY), me.publicKey());
    assert.deepEqual(closed, ["other"]);
    getAddress = async () => approve(me, "new");
    await reconnect();
    assert.equal(storage.get(KEY), me.publicKey());
  }
});

test("the connect screen may replace a dead session with another account", async () => {
  const { lobstrConnect } = await import("./lobstr");
  connected();
  live = [];
  getAddress = async () => approve(other, "other");
  assert.equal(await lobstrConnect(), other.publicKey());
  assert.equal(storage.get(KEY), other.publicKey());
});

test("after a disconnect, another account can connect", async () => {
  const { lobstrConnect, lobstrDisconnect } = await import("./lobstr");
  connected();
  await lobstrDisconnect();
  assert.deepEqual(closed, ["a"]);
  getAddress = async () => approve(other, "other");
  assert.equal(await lobstrConnect(), other.publicKey());
});

test("another tab switching accounts stops a running flow", async () => {
  const { freighterEnsureAccess, freighterSignMessage, freighterSignTransaction } = await import("./freighter");
  connected();
  approve(other, "other");
  storage.set(KEY, other.publicKey());
  const mismatch = (e: Error) =>
    e.message.startsWith(`LOBSTR is now connected to ${short(other)}, but this was started with ${short(me)}.`);
  signMessage = async () => assert.fail("asked the other account");
  await assert.rejects(freighterEnsureAccess(me.publicKey()), mismatch);
  await assert.rejects(freighterSignTransaction(XDR, PASS), mismatch);
  await assert.rejects(freighterSignMessage("hello", me.publicKey()), mismatch);
  assert.equal(calls.length, 0);
});

test("another tab disconnecting LOBSTR does not hand a running flow to Freighter", async () => {
  const { freighterEnsureAccess, freighterRequestAccess, freighterSignMessage, freighterSignTransaction } =
    await import("./freighter");
  const { lobstrDisconnect } = await import("./lobstr");
  const { humanizeChainError } = await import("./chain_errors");
  const { isFreighterAccessLost } = await import("../components/FreighterGate");
  // A Freighter that would answer, so only the routing keeps it out.
  Object.assign(window, { stellar: { platform: "mobile" } });
  mock.module("@/lib/walletconnect", { namedExports: { wcConnect: async () => "GFREIGHTER" } });
  connected();
  await freighterRequestAccess();
  storage.clear();
  const message = "LOBSTR was disconnected. Reload the page to connect again.";
  const lost = { message };
  await assert.rejects(freighterRequestAccess(), lost);
  await assert.rejects(freighterEnsureAccess(me.publicKey()), lost);
  await assert.rejects(freighterSignTransaction(XDR, PASS), lost);
  await assert.rejects(freighterSignMessage("hello", me.publicKey()), lost);
  // Shown as is, without a reconnect button that could only fail again.
  assert.equal(humanizeChainError(message, "XLM"), message);
  assert.equal(isFreighterAccessLost(message), false);
  // The Connect Freighter button disconnects first, so it still gets through.
  void lobstrDisconnect();
  assert.deepEqual(await freighterRequestAccess(), { address: "GFREIGHTER" });
  Object.assign(window, { stellar: undefined });
});

test("a transaction signed by another account is refused", async () => {
  const { lobstrSignTransaction } = await import("./lobstr");
  connected();
  signer = other;
  await assert.rejects(lobstrSignTransaction(XDR, PASS), /^Error: LOBSTR signed with a different account/);
});

test("a different transaction is refused even if the right account signed it", async () => {
  const { lobstrSignTransaction } = await import("./lobstr");
  connected();
  swapped = txOf(other);
  await assert.rejects(lobstrSignTransaction(XDR, PASS), /^Error: LOBSTR signed with a different account/);
  assert.equal(calls.length, 1);
});

test("disconnecting LOBSTR locks the inbox at once, and only if it was connected", async () => {
  const { lobstrDisconnect } = await import("./lobstr");
  const { loadUnlock, saveUnlock } = await import("./unlock_cache");
  saveUnlock(me.publicKey(), { pubKeyHex: "ab", curveSecret: new Uint8Array([1, 2]) });
  await lobstrDisconnect();
  assert.equal(loadUnlock()?.address, me.publicKey());
  connected();
  const pending = lobstrDisconnect();
  assert.equal(loadUnlock(), null);
  await pending;
});

test("disconnect forgets at once and never fails or hangs", async (t) => {
  const { lobstrDisconnect } = await import("./lobstr");
  connected();
  approve(other, "other");
  let otherEnded = false;
  closeSession = async (topic) => {
    if (topic === "a") throw new Error("relay down");
    await flush();
    otherEnded = true;
  };
  await lobstrDisconnect();
  assert.deepEqual(closed, ["a", "other"]);
  assert.equal(otherEnded, true);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  connected();
  closeSession = () => new Promise(() => {});
  let settled = false;
  const pending = lobstrDisconnect().then(() => void (settled = true));
  assert.equal(storage.get(KEY), undefined);
  await flush();
  assert.equal(settled, false);
  t.mock.timers.tick(3_000);
  await pending;
});

const flush = () => new Promise((r) => setImmediate(r));

test("an approval timeout closes the QR code, and a late approval is dropped", async (t) => {
  const { lobstrConnect } = await import("./lobstr");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let approveLate = () => {};
  let asked = () => {};
  const waiting = new Promise<void>((r) => (asked = r));
  getAddress = () => {
    asked();
    return new Promise((resolve) => (approveLate = () => resolve(approve(other, "other"))));
  };
  const attempt = assert.rejects(lobstrConnect(), /LOBSTR didn't confirm the connection/);
  await waiting;
  t.mock.timers.tick(120_000);
  await attempt;
  assert.equal(modalCloses, 1);
  approveLate();
  await flush();
  assert.equal(storage.get(KEY), undefined);
  assert.deepEqual(closed, ["other"]);
});

test("an error while connecting closes the QR code", async () => {
  const { lobstrConnect } = await import("./lobstr");
  getAddress = async () => {
    throw new Error("relay down");
  };
  await assert.rejects(lobstrConnect(), /relay down/);
  assert.equal(modalCloses, 1);
});

test("an expired session, or one moved to another account, is not live", async () => {
  const { lobstrSignTransaction } = await import("./lobstr");
  connected();
  expiry = Date.now() / 1000 - 1;
  await assert.rejects(lobstrSignTransaction(XDR, PASS), /not currently connected/);
  connected();
  expiry = Infinity;
  account = `stellar:testnet:${other.publicKey()}`;
  await assert.rejects(lobstrSignTransaction(XDR, PASS), /not currently connected/);
});

test("the kit is left with the live session's path, not a dead one before it", async () => {
  const { lobstrSignTransaction } = await import("./lobstr");
  connected();
  paths.value = [{ publicKey: me.publicKey(), topic: "dead" }, ...paths.value];
  await lobstrSignTransaction(XDR, PASS);
  assert.deepEqual(paths.value, [{ publicKey: me.publicKey(), topic: "a" }]);
});
