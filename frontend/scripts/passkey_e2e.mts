// Passkey smart account end to end on testnet: create it, fund it, then make a
// deposit that only the passkey authorizes, sponsored through our relay and
// OpenZeppelin Channels. The app's own passkey code runs in headless Chrome with
// a virtual authenticator, so no real device is involved.
//
// Run:  CHROME=<chrome-headless-shell> npx tsx --env-file=.env.local \
//         --env-file=../.env scripts/passkey_e2e.mts

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import * as StellarSdk from "@stellar/stellar-sdk";
import { CONTRACT_ID, NETWORK_PASSPHRASE, RPC_URL, horizonRecords } from "./_e2e_lib.mjs";

const here = createRequire(import.meta.url);
const backend = createRequire(new URL("../../backend/package.json", import.meta.url));
const esbuild = createRequire(here.resolve("tsx"))("esbuild");
const puppeteer = here("puppeteer-core");
const express = backend("express");
const { relayRouter } = await import("../../backend/src/relay.js");

process.env.PASSKEY_ENABLED = "1"; // this process's relay only

const PORT = 3461;
const TOKEN = "Bearer e2e"; // stands in for the Supabase session
const ORIGIN = `http://localhost:${PORT}`;
const AMOUNT = 10_000_000n; // 1 XLM
const XLM = 1;

const page = `
import * as S from "@stellar/stellar-sdk";
import { createPasskeyWallet, passkeyKit } from "./src/lib/passkey_wallet";
import { derivePasskeySeedHex } from "./src/lib/passkey_keys";
window.create = async () => {
  const w = await createPasskeyWallet("e2e");
  const stable = (await derivePasskeySeedHex(w.credentialId)) === (await derivePasskeySeedHex(w.credentialId));
  return { ...w, stable };
};
window.deposit = async (o) => {
  const kit = await passkeyKit();
  await kit.connectWallet({ prompt: true });
  const tx = await S.contract.AssembledTransaction.build({
    contractId: o.contract, method: "deposit", rpcUrl: o.rpc, networkPassphrase: o.passphrase,
    publicKey: kit.deployerPublicKey, parseResultXdr: (x) => x,
    args: [
      new S.Address(o.account).toScVal(),
      S.nativeToScVal(BigInt(o.amount), { type: "i128" }),
      S.xdr.ScVal.scvBytes(Buffer.from(o.commitment, "hex")),
      S.nativeToScVal(o.token, { type: "u32" }),
    ],
  });
  const r = await kit.signAndSubmit(tx);
  return { success: r.success, hash: r.hash, error: r.error && r.error.message };
};
`;

const bundle = await esbuild.build({
  stdin: { contents: page, resolveDir: new URL("..", import.meta.url).pathname, loader: "ts" },
  bundle: true,
  write: false,
  platform: "browser",
  logLevel: "error",
  define: {
    "process.env.NEXT_PUBLIC_RESOLVER_URL": JSON.stringify(ORIGIN),
    "process.env": "{}",
    global: "globalThis",
  },
  // smart-account-kit's wallet adapter imports a package we don't use. The app's
  // apiFetch needs a Supabase session, so a stand-in sends TOKEN instead.
  plugins: [{
    name: "stub",
    setup(b: any) {
      b.onResolve({ filter: /^@creit-tech\// }, () => ({ path: "x", namespace: "stub" }));
      b.onResolve({ filter: /^\.\/api$/ }, () => ({ path: "api", namespace: "session" }));
      b.onLoad({ filter: /.*/, namespace: "session" }, () => ({
        contents: `export const apiFetch = (path, init) => fetch(path, { ...init,
          headers: { "Content-Type": "application/json", Authorization: "${TOKEN}" } });`,
      }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "module.exports={}" }));
    },
  }],
});

const app = express();
app.use(express.json());
// Print the hash of everything the sponsor submits, the deployment included.
app.use((_q: unknown, res: any, next: () => void) => {
  const json = res.json.bind(res);
  res.json = (body: any) => (body?.data?.hash && console.log(`sponsored ${body.data.hash}`), json(body));
  next();
});
app.use(relayRouter(
  (q: any, res: any, next: () => void) =>
    q.header("authorization") === TOKEN ? next() : res.status(401).json({ error: "unauthorized" }),
  (_q: unknown, _s: unknown, next: () => void) => next()
));
app.get("/", (_q: unknown, res: any) => res.send('<script src="/p.js"></script>'));
app.get("/p.js", (_q: unknown, res: any) => res.type("js").send(bundle.outputFiles[0].text));
const server = app.listen(PORT);

const browser = await puppeteer.launch({ executablePath: process.env.CHROME, headless: true });
try {
  const tab = await browser.newPage();
  const cdp = await tab.createCDPSession();
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasPrf: true,
      hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await tab.goto(ORIGIN);

  const wallet: any = await tab.evaluate("window.create()");
  assert.ok(wallet.stable, "same passkey, same Bullet key seed");
  console.log(`account  ${wallet.contractId}`);

  // Fund the account with XLM from a throwaway friendbot account.
  const rpc = new StellarSdk.rpc.Server(RPC_URL);
  const funder = StellarSdk.Keypair.random();
  assert.ok((await fetch(`https://friendbot.stellar.org?addr=${funder.publicKey()}`)).ok, "friendbot");
  const sac = new StellarSdk.Contract(StellarSdk.Asset.native().contractId(NETWORK_PASSPHRASE));
  const tx = await rpc.prepareTransaction(
    new StellarSdk.TransactionBuilder(await rpc.getAccount(funder.publicKey()), {
      fee: "1000000",
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(sac.call(
        "transfer",
        new StellarSdk.Address(funder.publicKey()).toScVal(),
        new StellarSdk.Address(wallet.contractId).toScVal(),
        StellarSdk.nativeToScVal(AMOUNT, { type: "i128" }),
      ))
      .setTimeout(60)
      .build()
  );
  tx.sign(funder);
  const sent = await rpc.sendTransaction(tx);
  const funded = await rpc.pollTransaction(sent.hash);
  assert.equal(funded.status, "SUCCESS", "funding");
  console.log(`funding  ${sent.hash}`);

  const result: any = await tab.evaluate(`window.deposit(${JSON.stringify({
    contract: CONTRACT_ID, rpc: RPC_URL, passphrase: NETWORK_PASSPHRASE,
    account: wallet.contractId, amount: String(AMOUNT), token: XLM,
    // Top byte zero keeps it a canonical field element.
    commitment: "00" + randomBytes(31).toString("hex"),
  })})`);
  assert.ok(result.success, `passkey deposit: ${result.error}`);
  console.log(`deposit  ${result.hash}`);

  // The sponsor paid and the passkey account's XLM went into the pool.
  const effects = await horizonRecords(result.hash, "effects");
  assert.ok(
    effects.some((e) => e.type === "contract_debited" && e.contract === wallet.contractId && e.amount === "1.0000000"),
    "the passkey account was debited 1 XLM"
  );
  console.log("passkey e2e OK");
} finally {
  await browser.close();
  server.close();
}
process.exit(0);
