// LOBSTR flows against a stand-in for Stellar Wallets Kit. No relay, no phone:
// this checks our routing and session handling, not what LOBSTR itself does.
import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { Keypair } from "@stellar/stellar-base";
import { sep53Digest } from "./walletconnect";

const KEY = "bullet:lobstr-address";
const me = Keypair.random();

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
let account = `stellar:testnet:${me.publicKey()}`;
let methods = ["stellar_signXDR", "stellar_signMessage"];
let modal: (s: { open: boolean }) => void = () => {};
const calls: unknown[][] = [];
let getAddress: () => Promise<{ address: string }>;
let signMessage: (m: string) => Promise<{ signedMessage: string }>;

let rejection: { code: number; message: string } | undefined;

class WalletConnectModule {
  modal = {
    subscribeState: (fn: typeof modal) => {
      modal = fn;
      return () => {};
    },
  };
  isAvailable = async () => true;
  getSessions = async () =>
    live.map((topic) => ({ topic, namespaces: { stellar: { accounts: [account], methods } } }));
  getAddress = () => getAddress();
  signMessage = (m: string) => signMessage(m);
  signTransaction = async (...args: unknown[]) => {
    calls.push(args);
    if (rejection) throw rejection;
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
  rejection = undefined;
  account = `stellar:testnet:${me.publicKey()}`;
  methods = ["stellar_signXDR", "stellar_signMessage"];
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
  await assert.rejects(lobstrSignTransaction("XDR", "PASS"), CANCELLED);
  signMessage = async () => {
    throw REJECTED;
  };
  await assert.rejects(lobstrSignMessage("hello"), CANCELLED);
});

test("a wallet without a testnet account is refused", async () => {
  const { lobstrConnect } = await import("./lobstr");
  account = `stellar:pubnet:${me.publicKey()}`;
  getAddress = async () => {
    paths.value = [{ publicKey: me.publicKey(), topic: "a" }];
    live = ["a"];
    return { address: me.publicKey() };
  };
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
  await assert.rejects(lobstrSignMessage("hello"), /didn't allow message signing/);
});

test("a signature that is not SEP-53 is refused", async () => {
  const { lobstrSignMessage } = await import("./lobstr");
  connected();
  signMessage = async (m) => ({ signedMessage: me.sign(Buffer.from(m)).toString("base64") });
  await assert.rejects(lobstrSignMessage("hello"), /didn't match the SEP-53 format/);
});

test("a reused session on the other network is refused and forgotten", async () => {
  const { lobstrConnect } = await import("./lobstr");
  connected();
  account = `stellar:pubnet:${me.publicKey()}`;
  getAddress = async () => assert.fail("opened a new approval");
  await assert.rejects(lobstrConnect(), /another network. Switch it to Testnet/);
  assert.equal(storage.get(KEY), undefined);
});

test("a wallet error while signing reads as the wallet's, not the network's", async () => {
  const { lobstrSignTransaction } = await import("./lobstr");
  const { humanizeChainError } = await import("./chain_errors");
  connected();
  rejection = { code: -32000, message: "Request expired. Please try again." };
  const error = await lobstrSignTransaction("XDR", "PASS").then(assert.fail, (e: Error) => e);
  assert.equal(humanizeChainError(error.message, "XLM"), "LOBSTR: Request expired. Please try again.");
});
