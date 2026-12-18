import { test, beforeEach } from "node:test";
import { strict as assert } from "node:assert";
import { poolFund, type PoolFundDeps } from "./pool_fund";
import { recoverPoolNotes } from "./pool_recover";
import { IN_FLIGHT_EXPIRY_MS, reconcilePool, type ReconcileDeps } from "./pool_reconcile";
import { addNote, balanceByToken, listNotes } from "./pool_wallet";
import { TxOutcomeUnknown } from "./tx_submit";
import type { ClaimPayload } from "./claim_link";

const mem = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
} as Storage;

const ADDR = "GFUNDER";
const OWNER_PUB = "aa".repeat(32);
const T0 = "2026-10-03T00:00:00.000Z";
beforeEach(() => mem.clear());

function deps(depositError?: Error) {
  const backups: ClaimPayload[] = [];
  const d: PoolFundDeps = {
    postNote: async (p) => void backups.push(p),
    deposit: async () => {
      if (depositError) throw depositError;
      return "deposit-tx";
    },
    makeNote: (digest, value, tokenId) => ({ secret: "5150", recipientDigest: digest, value, tokenId }),
    now: () => T0,
  };
  return { d, backups };
}

const fund = (d: PoolFundDeps) =>
  poolFund(ADDR, { amount: 40_000_000n, tokenId: 1, ownerDigest: "42", ownerPubKeyHex: OWNER_PUB }, d);

const chain = (over: Partial<ReconcileDeps> = {}): ReconcileDeps => ({
  getPathIndices: async () => null,
  isSpent: async () => false,
  postNote: async () => {},
  now: () => Date.parse(T0) + 60_000,
  ...over,
});

test("a rejected deposit leaves no arriving note and nothing in the balance", async () => {
  const { d } = deps(new Error("User declined access"));
  await assert.rejects(() => fund(d), /declined/);
  assert.equal(listNotes(ADDR)[0].status, "failed");
  assert.deepEqual(balanceByToken(ADDR), {});
});

test("an unconfirmed deposit stays pending until the chain decides", async () => {
  const { d } = deps(new TxOutcomeUnknown("deposit not confirmed yet"));
  await assert.rejects(() => fund(d), TxOutcomeUnknown);
  assert.equal(listNotes(ADDR)[0].status, "pending");
  assert.deepEqual(balanceByToken(ADDR), { 1: 40_000_000n });

  // Inside the window: still pending. Past it with no leaf: failed.
  await reconcilePool(ADDR, chain({ now: () => Date.parse(T0) + IN_FLIGHT_EXPIRY_MS - 1 }));
  assert.equal(listNotes(ADDR)[0].status, "pending");
  await reconcilePool(ADDR, chain({ now: () => Date.parse(T0) + IN_FLIGHT_EXPIRY_MS + 1 }));
  assert.equal(listNotes(ADDR)[0].status, "failed");
  assert.deepEqual(balanceByToken(ADDR), {});
});

test("a successful deposit becomes ready on the next reconcile, no manual refresh", async () => {
  const { d } = deps();
  await fund(d);
  assert.equal(listNotes(ADDR)[0].status, "pending");
  assert.equal(listNotes(ADDR)[0].fundedTx, "deposit-tx");
  const r = await reconcilePool(ADDR, chain({ getPathIndices: async () => [0, 0, 1] }));
  assert.equal(r.promoted, 1);
  assert.equal(listNotes(ADDR)[0].status, "ready");
  assert.equal(listNotes(ADDR)[0].note.leafIndex, 4);
});

test("recovery does not resurrect a failed deposit from its backup", async () => {
  const { d, backups } = deps(new Error("tx ended with status: FAILED"));
  await assert.rejects(() => fund(d));
  assert.equal(backups.length, 1, "the backup was posted before the deposit");
  await recoverPoolNotes(ADDR, {
    fetchPayloads: async () => backups,
    isSpent: async () => false,
    getPathIndices: async () => null,
  });
  assert.equal(listNotes(ADDR).length, 1);
  assert.equal(listNotes(ADDR)[0].status, "failed");
  assert.deepEqual(balanceByToken(ADDR), {});
});

test("a failed note the chain does show is promoted by recovery", async () => {
  const { d, backups } = deps(new Error("tx ended with status: FAILED"));
  await assert.rejects(() => fund(d));
  await recoverPoolNotes(ADDR, {
    fetchPayloads: async () => backups,
    isSpent: async () => false,
    getPathIndices: async () => [1, 1],
  });
  assert.equal(listNotes(ADDR)[0].status, "ready");
  assert.deepEqual(balanceByToken(ADDR), { 1: 40_000_000n });
});

test("recovery promotes an already-held pending note", async () => {
  addNote(ADDR, {
    note: { secret: "77", recipientDigest: "42", value: 9n, tokenId: 2 },
    status: "pending",
    createdAt: T0,
  });
  await recoverPoolNotes(ADDR, {
    fetchPayloads: async () => [],
    isSpent: async () => false,
    getPathIndices: async () => [1],
  });
  assert.equal(listNotes(ADDR)[0].status, "ready");
  assert.equal(listNotes(ADDR)[0].note.leafIndex, 1);
});
