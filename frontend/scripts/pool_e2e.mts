// End to end on testnet through the same functions /send and /pool use: add
// funds, send privately, restore both sides from backups on an empty browser,
// withdraw. The notes registry is in memory, because the live one only accepts
// registered users. Accounts are throwaway and funded by friendbot.
//
// Run:  npx tsx --env-file=.env.local scripts/pool_e2e.mts

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as StellarSdk from "@stellar/stellar-sdk";
import type { ClaimPayload } from "../src/lib/claim_link";

for (const k of ["WASM", "ZKEY"])
  process.env[`NEXT_PUBLIC_JOINSPLIT_${k}`] = fileURLToPath(
    new URL(`../public/circuits/joinsplit.${k.toLowerCase()}`, import.meta.url)
  );

const storage = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  },
});

const { localSigner, horizonRecords } = await import("./_e2e_lib.mjs");
const { poolFund } = await import("../src/lib/pool_fund");
const { poolSend } = await import("../src/lib/pool_send");
const { depositExistingNote, transferNote, withdrawNote } = await import("../src/lib/pool_ops");
const { recoverPoolNotes } = await import("../src/lib/pool_recover");
const { listNotes } = await import("../src/lib/pool_wallet");
const { fetchPath, frHex } = await import("../src/lib/pool_path");
const { noteCommitment, noteNullifier } = await import("../src/lib/pool_note");
const { isNullifierUsed } = await import("../src/lib/nullifier");
const { deriveStealthDigest } = await import("../src/lib/stealth");
const nacl = (await import("tweetnacl")).default;

async function account() {
  const kp = StellarSdk.Keypair.random();
  const r = await fetch(`https://friendbot.stellar.org?addr=${kp.publicKey()}`);
  if (!r.ok) throw new Error(`friendbot ${r.status}`);
  const pub = Buffer.from(nacl.sign.keyPair.fromSeed(randomBytes(32)).publicKey).toString("hex");
  return { address: kp.publicKey(), sign: localSigner(kp), pub };
}

const registry = new Map<string, ClaimPayload[]>();
const postNote = async (p: ClaimPayload, pub: string) =>
  void registry.set(pub, [...(registry.get(pub) ?? []), p]);

async function waitIndexed(commitment: string) {
  for (let i = 0; i < 40; i++) {
    if (await fetchPath(commitment)) return;
    await new Promise((r) => setTimeout(r, 6000));
  }
  throw new Error("leaf never indexed");
}

/** Forget the browser, then rebuild the balance from the backups alone. */
async function restore(who: { address: string; pub: string }) {
  storage.clear();
  await recoverPoolNotes(who.address, {
    fetchPayloads: async () => registry.get(who.pub) ?? [],
    isSpent: (n) => isNullifierUsed(who.address, frHex(noteNullifier(n))),
    getPathIndices: async (c) => (await fetchPath(c))?.pathIndices ?? null,
  });
  return listNotes(who.address);
}
const ready = (notes: ReturnType<typeof listNotes>) =>
  notes.filter((s) => s.status === "ready").map((s) => s.note.value);

const [a, b] = [await account(), await account()];
const XLM = 1;

const funded = await poolFund(
  a.address,
  { amount: 50_000_000n, tokenId: XLM, ownerDigest: deriveStealthDigest(a.pub).recipientDigest, ownerPubKeyHex: a.pub },
  { postNote, deposit: (n) => depositExistingNote(a.address, n, a.sign) }
);
console.log(`fund     ${funded.txHash}`);
await waitIndexed(noteCommitment(funded.note));
assert.deepEqual(ready(await restore(a)), [50_000_000n], "sender restores the deposit");

const sent = await poolSend(
  a.address,
  { amount: 20_000_000n, tokenId: XLM, ownerPubKeyHex: a.pub, recipientPubKeyHex: b.pub, recipientHandle: "e2e" },
  {
    postNote,
    digestFor: (pub) => deriveStealthDigest(pub).recipientDigest,
    transfer: (s, r, c) => transferNote(a.address, s, r, c, a.sign),
  }
);
console.log(`send     ${sent.txHash}`);
assert.equal(sent.delivered, true, "note delivered to the recipient");
// The hidden amount: the transfer moves nothing Horizon can see. The deposit is
// the control, so an empty list cannot come from asking the wrong way.
assert.notEqual((await horizonRecords(funded.txHash, "effects")).length, 0, "deposit has effects");
assert.deepEqual(await horizonRecords(sent.txHash, "effects"), [], "in-pool transfer has no Horizon effects");

const received = (await (async () => {
  for (const p of registry.get(b.pub) ?? []) await waitIndexed(noteCommitment({ ...p, value: BigInt(p.amount), tokenId: p.tokenId ?? 0 }));
  return restore(b);
})());
assert.deepEqual(ready(received), [20_000_000n], "recipient restores exactly the amount sent");

let mine: ReturnType<typeof listNotes> = [];
for (let i = 0; i < 20 && ready(mine).length === 0; i++) {
  mine = await restore(a);
  if (ready(mine).length === 0) await new Promise((r) => setTimeout(r, 6000));
}
assert.deepEqual(ready(mine), [30_000_000n], "sender restores only the change");

const out = await withdrawNote(b.address, received[0].note, b.address, b.sign);
console.log(`withdraw ${out}`);
assert.deepEqual(ready(await restore(b)), [], "withdrawn note is not spendable after restore");

console.log("pool e2e OK");
process.exit(0);
