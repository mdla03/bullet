// LOBSTR flows against a stand-in for Stellar Wallets Kit. No relay, no phone:
// this checks our routing and session handling, not what LOBSTR itself does.
import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { Keypair } from "@stellar/stellar-base";
import { sep53Digest } from "./walletconnect";

const KEY = "bullet:lobstr-address";
const me = Keypair.random();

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
let modal: (s: { open: boolean }) => void = () => {};
const calls: unknown[][] = [];
let getAddress: () => Promise<{ address: string }>;
let signMessage: (m: string) => Promise<{ signedMessage: string }>;

class WalletConnectModule {
  modal = {
    subscribeState: (fn: typeof modal) => {
      modal = fn;
      return () => {};
    },
  };
  isAvailable = async () => true;
  getSessions = async () => live.map((topic) => ({ topic }));
  getAddress = () => getAddress();
  signMessage = (m: string) => signMessage(m);
  signTransaction = async (...args: unknown[]) => {
    calls.push(args);
    return { signedTxXdr: "SIGNED" };
  };
}

mock.module("@creit.tech/stellar-wallets-kit", {
  namedExports: { StellarWalletsKit: { init() {} }, Networks: { TESTNET: "t", PUBLIC: "p" } },
});
mock.module("@creit.tech/stellar-wallets-kit/modules/wallet-connect", {
  namedExports: { WalletConnectModule, WalletConnectTargetChain: { TESTNET: "t", PUBLIC: "p" } },
});
mock.module("@creit.tech/stellar-wallets-kit/state", { namedExports: { wcSessionPaths: paths } });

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
  getAddress = async () => ({ address: me.publicKey() });
  signMessage = async (m) => ({ signedMessage: me.sign(sep53Digest(m)).toString("base64") });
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
  assert.equal(await freighterSignTransaction("XDR", "PASS"), "SIGNED");
  assert.deepEqual(calls, [["XDR", { networkPassphrase: "PASS", address: me.publicKey() }]]);
});

test("a dead session refuses to sign and offers a reconnect", async () => {
  const { lobstrSignTransaction } = await import("./lobstr");
  const { isFreighterAccessLost } = await import("../components/FreighterGate");
  connected();
  live = [];
  await assert.rejects(lobstrSignTransaction("XDR", "PASS"), (e: Error) => isFreighterAccessLost(e.message));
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
  await assert.rejects(lobstrSignMessage("hello"), /Use Freighter/);
});
