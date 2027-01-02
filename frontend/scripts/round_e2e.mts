// A payout round of 10 on testnet through the functions /round uses. One wallet
// prompt is rejected, then only that payment is retried. The sender is a
// throwaway friendbot account. Payees need no account: their inboxes are in
// memory, because the live registry only accepts registered users. Ends by
// checking the exported CSV against Horizon (verify_round_csv.mts).
//
// Run:  npx tsx --env-file=.env.local scripts/round_e2e.mts [out.csv]

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as StellarSdk from "@stellar/stellar-sdk";
import type { HandleCheck, RoundPayment } from "../src/lib/payout_round";
import type { PayDeps } from "../src/lib/round_payment";

const storage = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  },
});

const { localSigner, HORIZON_URL, CONTRACT_ID } = await import("./_e2e_lib.mjs");
const { verifyRoundCsv } = await import("./verify_round_csv.mjs");
const { parseRound, planRound, handleKey, sendRound, roundCsv } = await import("../src/lib/payout_round");
const { payOne, amountParts } = await import("../src/lib/round_payment");
const { depositNote, getDepositTx } = await import("../src/lib/deposit");
const { fetchPath } = await import("../src/lib/pool_path");
const { TOKENS } = await import("../src/lib/amount");
const nacl = (await import("tweetnacl")).default;

const COUNT = 10;
const REJECTED = 3; // position in the round
const XLM = TOKENS[1];

const kp = StellarSdk.Keypair.random();
const friendbot = await fetch(`https://friendbot.stellar.org?addr=${kp.publicKey()}`);
if (!friendbot.ok) throw new Error(`friendbot ${friendbot.status}`);
const sender = kp.publicKey();
console.log(`sender ${sender}`);

// Distinct amounts, so a row paired with another row's hash is caught.
const text = Array.from({ length: COUNT }, (_, i) => `github:e2e-payee-${i}, 1.${String(i + 1).padStart(2, "0")}`).join("\n");
const rows = parseRound(text, XLM);
const checks = new Map<string, HandleCheck>(
  rows.map((r) => [
    handleKey(r.handle),
    {
      status: "registered",
      handle: r.handle,
      address: StellarSdk.Keypair.random().publicKey(),
      pubKeyHex: Buffer.from(nacl.sign.keyPair.fromSeed(randomBytes(32)).publicKey).toString("hex"),
    },
  ])
);
const plan = planRound(rows, checks, [], new Set());
assert.equal(plan.filter((p) => p.payable).length, COUNT, "every line is payable");
let payments: RoundPayment[] = plan.map((p) => ({ row: p.row, check: p.check!, status: "pending" }));

let reject = false;
let prompts = 0;
const signed = localSigner(kp);
const delivered: string[] = [];
const unused = async () => {
  throw new Error("no invites in this run");
};
const deps: PayDeps = {
  store: { load: async () => [], save: async () => {} },
  postNote: async (p) => void delivered.push(p.secret),
  commitInvite: unused,
  prepareInvite: unused,
  onPaid: () => {},
  getTx: getDepositTx,
  isIndexed: async (c) => (await fetchPath(c)) !== null,
  contractId: CONTRACT_ID,
  signTx: async (xdr) => {
    prompts++;
    if (reject) throw new Error("User declined access");
    return signed(xdr);
  },
  deposit: (commitment, amount, sign, tokenId, onSubmitting) =>
    depositNote(sender, commitment, amount, sign, tokenId, onSubmitting),
};

async function send(positions: number[]) {
  payments = await sendRound(payments, positions, {
    pay: (row, c) => {
      assert.ok(c.status === "registered");
      reject = row === rows[REJECTED] && prompts === REJECTED;
      const { handle, address, pubKeyHex } = c;
      return payOne(sender, { line: row.line, stroops: row.stroops!, tokenId: XLM.id, handle, address, pubKeyHex }, deps);
    },
    onProgress: () => {},
  });
}

const all = payments.map((_, i) => i);
const statuses = () => payments.map((p) => p.status);
const hashes = () => payments.map((p) => p.record?.tx?.hash);

// 1. The rejected prompt stops the round.
await send(all);
assert.deepEqual(statuses(), all.map((i) => (i < REJECTED ? "sent" : i === REJECTED ? "failed" : "pending")));
const rejectedHash = hashes()[REJECTED]!;
console.log(`rejected line ${rows[REJECTED].line}, ${payments[REJECTED].error}`);

// 2. The rest of the round.
await send(all.filter((i) => payments[i].status === "pending"));
assert.deepEqual(statuses(), all.map((i) => (i === REJECTED ? "failed" : "sent")));

// 3. Retry only the rejected one.
const before = hashes();
const promptsBefore = prompts;
await send([REJECTED]);
assert.deepEqual(statuses(), all.map(() => "sent"), "10 sent");
assert.equal(prompts - promptsBefore, 1, "the retry asked for one signature");
for (const i of all) if (i !== REJECTED) assert.equal(hashes()[i], before[i], `line ${rows[i].line} kept its hash`);
assert.equal(new Set(hashes()).size, COUNT, "10 distinct hashes");
assert.equal(delivered.length, COUNT, "10 notes delivered");
assert.equal((await fetch(`${HORIZON_URL}/transactions/${rejectedHash}`)).status, 404, "the rejected tx never landed");

const csv = roundCsv(
  payments.map((p) => {
    const { amount, token } = amountParts(p.record!);
    // No claim_link column: it would hold claim secrets.
    return { line: p.row.line, handle: p.row.handle, amount, token, status: p.status, txHash: p.record!.tx!.hash };
  })
);
const out = process.argv[2] ?? join(tmpdir(), "bullet-round-e2e.csv");
writeFileSync(out, csv);
console.log(`csv ${out}`);
assert.equal(await verifyRoundCsv(csv, sender), COUNT);

console.log("round e2e OK");
process.exit(0);
