// Testnet deposit and claim once per wallet path, through the app's own wallet
// and money functions (lib/freighter, lib/lobstr, lib/deposit,
// lib/prove_browser, lib/claim_tx).
//
// It does NOT drive a real extension or phone:
//   freighter: a stand-in for the extension's content script answers the real
//     @stellar/freighter-api over window.postMessage with a local key.
//   lobstr: a scripted WalletConnect wallet with a local key pairs over the
//     real relay with the app's Stellar Wallets Kit module. Only the QR modal
//     (@reown/appkit) is replaced, by handing its URI to that wallet.
//
// Run (fresh friendbot accounts, no secrets needed):
//   npx tsx --env-file=.env.local scripts/wallet_e2e.mts [freighter|lobstr]

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as StellarSdk from "@stellar/stellar-sdk";

// LOBSTR is off by default, see lib/lobstr.ts.
process.env.NEXT_PUBLIC_LOBSTR_ENABLED = "1";
const PATHS = process.argv[2] ? [process.argv[2]] : ["freighter", "lobstr"];
const PASSPHRASE = process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE ?? StellarSdk.Networks.TESTNET;
assert.equal(PASSPHRASE, StellarSdk.Networks.TESTNET, "testnet only");
const AMOUNT = 12_345_678n;
const XLM = 1;

// The QR modal needs a DOM. Its only job here is to receive the pairing URI.
let onPairingUri: (uri: string) => void = () => {};
Object.assign(globalThis, { __pairingUri: (uri: string) => onPairingUri(uri) });
const STUB =
  "export const mainnet = {};" +
  "export const createAppKit = () => ({ open: ({ uri }) => globalThis.__pairingUri(uri)," +
  " close() {}, subscribeState: () => () => {} });";
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "@reown/appkit/core" || specifier === "@reown/appkit/networks"
      ? { url: `data:text/javascript,${encodeURIComponent(STUB)}`, shortCircuit: true }
      : next(specifier, context),
});

// The prover fetches the circuit files at site-relative paths.
const PUBLIC = new URL("../public", import.meta.url).pathname;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
  typeof input === "string" && input.startsWith("/")
    ? new Response(await readFile(PUBLIC + input))
    : realFetch(input as never, init)) as typeof fetch;

const storage = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  },
});

// With a window defined, WalletConnect logs every relay message at trace level,
// signatures included. Drop those lines. pino writes through a patched
// stdout.write, so this catches it.
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string | Uint8Array, ...rest: never[]) =>
  String(chunk).startsWith('{"level":') || write(chunk, ...rest)) as typeof process.stdout.write;

// WalletConnect writes its store to the working directory.
process.chdir(mkdtempSync(join(tmpdir(), "wallet-e2e-")));

/** What both stand-in wallets do with their key. */
function signerFor(kp: StellarSdk.Keypair) {
  const calls = { tx: 0, message: 0 };
  return {
    calls,
    tx(xdr: string) {
      calls.tx++;
      const tx = StellarSdk.TransactionBuilder.fromXDR(xdr, PASSPHRASE);
      tx.sign(kp);
      return tx.toXDR();
    },
    message(text: string) {
      calls.message++;
      return kp.sign(sep53Digest(text)).toString("base64");
    },
  };
}
type Signer = ReturnType<typeof signerFor>;

function startExtension(kp: StellarSdk.Keypair, signer: Signer) {
  type Listener = (ev: { source: unknown; data: Record<string, unknown> }) => void;
  const listeners = new Set<Listener>();
  const win = {
    location: { origin: "http://localhost:3000" },
    addEventListener: (_t: string, fn: Listener) => listeners.add(fn),
    removeEventListener: (_t: string, fn: Listener) => listeners.delete(fn),
    postMessage(msg: Record<string, string>) {
      const reply: Record<string, unknown> = {
        REQUEST_CONNECTION_STATUS: { isConnected: true },
        REQUEST_ALLOWED_STATUS: { isAllowed: true },
        REQUEST_ACCESS: { publicKey: kp.publicKey() },
        REQUEST_PUBLIC_KEY: { publicKey: kp.publicKey() },
        REQUEST_NETWORK_DETAILS: { networkDetails: { networkPassphrase: PASSPHRASE } },
      }[msg.type] ?? {};
      if (msg.type === "SUBMIT_TRANSACTION") reply.signedTransaction = signer.tx(msg.transactionXdr);
      if (msg.type === "SUBMIT_BLOB") reply.signedBlob = signer.message(msg.blob);
      setTimeout(() => {
        for (const fn of listeners)
          fn({
            source: win,
            data: { source: "FREIGHTER_EXTERNAL_MSG_RESPONSE", messagedId: msg.messageId, ...reply },
          });
      }, 0);
    },
  };
  Object.assign(globalThis, { window: win });
}

async function startWalletConnectWallet(kp: StellarSdk.Keypair, signer: Signer) {
  const projectId = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID;
  assert.ok(projectId, "NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID is required");
  Object.assign(globalThis, { window: { location: { origin: "http://localhost:3000" } } });
  const { SignClient } = await import("@walletconnect/sign-client");
  const wallet = await SignClient.init({
    projectId,
    metadata: { name: "Scripted wallet", description: "e2e", url: "http://localhost:3000", icons: [] },
    storageOptions: { database: ":memory:" },
    customStoragePrefix: "wallet",
  });
  wallet.on("session_proposal", async ({ id }) => {
    await wallet.approve({
      id,
      namespaces: {
        stellar: {
          chains: ["stellar:testnet"],
          accounts: [`stellar:testnet:${kp.publicKey()}`],
          methods: ["stellar_signXDR", "stellar_signMessage"],
          events: [],
        },
      },
    });
  });
  wallet.on("session_request", async ({ id, topic, params }) => {
    const { method, params: args } = params.request;
    const result =
      method === "stellar_signXDR"
        ? { signedXDR: signer.tx(args.xdr) }
        : { signature: signer.message(args.message) };
    await wallet.respond({ topic, response: { id, jsonrpc: "2.0", result } });
  });
  const paired = new Set<string>();
  onPairingUri = (uri) => {
    if (!paired.has(uri)) void (paired.add(uri), wallet.pair({ uri }));
  };
}

const { sep53Digest } = await import("../src/lib/walletconnect");
const { isKnownRoot, sleep, waitForLeaf } = await import("./_e2e_lib.mjs");
// Imported before a stand-in defines window, so nothing takes this for a browser at load.
const freighter = await import("../src/lib/freighter");
const { deriveStealthDigest } = await import("../src/lib/stealth");
const { computeCommitment } = await import("../src/lib/commitment");
const { depositNote } = await import("../src/lib/deposit");
const { proveBrowser } = await import("../src/lib/prove_browser");
const { claimNote } = await import("../src/lib/claim_tx");
const { signatureToHex, KEY_DOMAIN_MESSAGE } = await import("../src/lib/register");
const { deriveBulletKeys } = await import("../src/lib/notes");

async function fundedKeypair() {
  const kp = StellarSdk.Keypair.random();
  const r = await realFetch(`https://friendbot.stellar.org?addr=${kp.publicKey()}`);
  assert.ok(r.ok, `friendbot ${r.status}`);
  return kp;
}

async function run(path: string) {
  assert.ok(path === "freighter" || path === "lobstr", `unknown wallet path ${path}`);
  const kp = await fundedKeypair();
  const signer = signerFor(kp);
  console.log(`[${path}] account ${kp.publicKey()}`);
  storage.clear();
  if (path === "freighter") startExtension(kp, signer);
  else await startWalletConnectWallet(kp, signer);

  if (path === "lobstr") await (await import("../src/lib/lobstr")).lobstrConnect();
  const { address } = await freighter.freighterRequestAccess();
  assert.equal(address, kp.publicKey(), "connected the wallet's account");
  const sign = (xdr: string) => freighter.freighterSignTransaction(xdr, PASSPHRASE);

  const keys = deriveBulletKeys(
    signatureToHex(await freighter.freighterSignMessage(KEY_DOMAIN_MESSAGE, address))
  );
  const { recipientDigest } = deriveStealthDigest(keys.pubKeyHex);
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  bytes[0] = 0;
  const secret = BigInt("0x" + Buffer.from(bytes).toString("hex")).toString();
  const commitment = computeCommitment(secret, recipientDigest, AMOUNT.toString(), String(XLM));

  const depositTx = await depositNote(address, BigInt(commitment), AMOUNT, sign, XLM);
  console.log(`[${path}] deposit ${depositTx}`);
  await waitForLeaf(commitment);

  let proof = await proveBrowser(secret, recipientDigest, AMOUNT.toString(), String(XLM));
  for (let i = 0; !(await isKnownRoot(proof.root, address)); i++) {
    assert.ok(i < 12, "the indexer never posted a root this note could prove against");
    await sleep(20_000);
    proof = await proveBrowser(secret, recipientDigest, AMOUNT.toString(), String(XLM));
  }

  await freighter.freighterEnsureAccess(address);
  const claimTx = await claimNote(
    address,
    proof.proof_a,
    proof.proof_b,
    proof.proof_c,
    proof.root,
    proof.nullifier,
    BigInt(recipientDigest).toString(16).padStart(64, "0"),
    AMOUNT,
    sign,
    XLM,
    proof.amountCommitmentX,
    proof.amountCommitmentY
  );
  console.log(`[${path}] claim   ${claimTx}`);
  assert.deepEqual(signer.calls, { tx: 2, message: 1 }, "every signature came from this wallet path");
}

for (const path of PATHS) await run(path);
console.log(`wallet e2e OK: ${PATHS.join(", ")}`);
// The relay and RPC sockets keep the process alive.
process.exit(0);
