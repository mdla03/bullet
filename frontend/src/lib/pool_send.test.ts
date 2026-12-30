import { test, beforeEach } from "node:test";
import { strict as assert } from "node:assert";
import {
  NoCoveringNote,
  SendUnconfirmed,
  pickSource,
  poolSend,
  type PoolSendDeps,
  type PoolSendInput,
} from "./pool_send";
import { noteCommitment, type PoolNote } from "./pool_note";
import {
  addNote,
  balanceByToken,
  listNotes,
  listOutgoing,
  updateNote,
  type StoredNote,
} from "./pool_wallet";
import { recoverPoolNotes } from "./pool_recover";
import { IN_FLIGHT_EXPIRY_MS, reconcilePool, type ReconcileDeps } from "./pool_reconcile";
import { TxOutcomeUnknown } from "./tx_submit";
import type { ClaimPayload } from "./claim_link";

const mem = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
} as Storage;

const ADDR = "GSENDER";
const TOKEN = 1;
const OWNER_PUB = "aa".repeat(32);
const RECIP_PUB = "bb".repeat(32);
const T0 = "2026-10-03T00:00:00.000Z";

beforeEach(() => mem.clear());

function setup(opts: {
  notes?: StoredNote[];
  failBackup?: boolean;
  failDeliver?: boolean;
  transferError?: Error;
  duringTransfer?: () => Promise<void> | void;
} = {}) {
  for (const n of opts.notes ?? []) addNote(ADDR, n);
  const log: string[] = [];
  const posts: { payload: ClaimPayload; to: string }[] = [];
  const transfers: { source: PoolNote; recipientNote: PoolNote; changeNote: PoolNote }[] = [];
  let seq = 0;
  const deps: PoolSendDeps = {
    postNote: async (payload, to) => {
      const kind = to === OWNER_PUB ? (payload.deliverTo ? "backup-out" : "backup-change") : "deliver";
      log.push(kind);
      if (kind !== "deliver" && opts.failBackup) throw new Error("registry down");
      if (kind === "deliver" && opts.failDeliver) throw new Error("rate limited");
      posts.push({ payload, to });
    },
    transfer: async (source, recipientNote, changeNote) => {
      log.push("transfer");
      transfers.push({ source, recipientNote, changeNote });
      await opts.duringTransfer?.();
      if (opts.transferError) throw opts.transferError;
      return "transfer-tx";
    },
    digestFor: (pub) => (pub === OWNER_PUB ? "42" : "77"),
    // Distinct, deterministic secrets so a mixup is detectable.
    makeNote: (digest, value, tokenId) => ({
      secret: String(9000 + ++seq),
      recipientDigest: digest,
      value,
      tokenId,
    }),
    now: () => T0,
  };
  return { deps, log, posts, transfers };
}

const ready = (secret: string, value: bigint): StoredNote => ({
  note: { secret, recipientDigest: "42", value, tokenId: TOKEN, leafIndex: 3 },
  status: "ready",
  createdAt: "2026-10-01T00:00:00Z",
});

const input = (amount: bigint): PoolSendInput => ({
  amount,
  tokenId: TOKEN,
  ownerPubKeyHex: OWNER_PUB,
  recipientPubKeyHex: RECIP_PUB,
  recipientHandle: "github:alice",
});

const statusOf = (secret: string) => listNotes(ADDR).find((s) => s.note.secret === secret)?.status;

const chain = (over: Partial<ReconcileDeps> = {}): ReconcileDeps => ({
  getPathIndices: async () => null,
  isSpent: async () => false,
  postNote: async () => {},
  now: () => Date.parse(T0) + 60_000,
  ...over,
});

test("pool covers the amount: backups first, one transfer, recipient note delivered", async () => {
  const t = setup({ notes: [ready("big", 90_000_000n), ready("small", 30_000_000n)] });
  const steps: string[] = [];
  const r = await poolSend(ADDR, input(25_000_000n), t.deps, (s) => steps.push(s));
  assert.equal(r.delivered, true);
  assert.equal(t.transfers.length, 1);
  assert.equal(t.transfers[0].source.secret, "small", "uses the smallest covering note");
  assert.deepEqual(t.log, ["backup-change", "backup-out", "transfer", "deliver"]);
  const delivered = t.posts.filter((p) => p.to === RECIP_PUB);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].payload.amount, 25_000_000);
  assert.equal(delivered[0].payload.recipientHandle, "github:alice");
  assert.equal(delivered[0].payload.secret, t.transfers[0].recipientNote.secret);
  assert.equal(delivered[0].payload.deliverTo, undefined, "recipient copy has no sender-only field");
  assert.deepEqual(steps, ["preparing", "proving", "delivering"]);
  assert.equal(statusOf("small"), "spent");
  assert.equal(listOutgoing(ADDR)[0].state, "delivered");
  // Change of 5 is pending and counted; the spent 30 is not.
  assert.deepEqual(balanceByToken(ADDR), { 1: 95_000_000n });
});

test("shortfall: throws NoCoveringNote and makes no transfer or post calls", async () => {
  // 11 held does not cover 25 as a single input; poolSend must never top up.
  const t = setup({ notes: [ready("part", 11_000_000n), ready("other", 12_000_000n)] });
  await assert.rejects(() => poolSend(ADDR, input(25_000_000n), t.deps), NoCoveringNote);
  assert.deepEqual(t.log, []);
  assert.equal(listNotes(ADDR).length, 2, "no note added");
  assert.equal(listOutgoing(ADDR).length, 0);
});

test("a pending or wrong-token note does not count as covering", async () => {
  const pending: StoredNote = { ...ready("pend", 90_000_000n), status: "pending" };
  const other: StoredNote = ready("tok", 80_000_000n);
  other.note.tokenId = 0;
  const t = setup({ notes: [pending, other] });
  await assert.rejects(() => poolSend(ADDR, input(25_000_000n), t.deps), NoCoveringNote);
  assert.deepEqual(t.log, []);
});

test("transfer definitely fails: no delivery, source released, change not counted", async () => {
  const t = setup({ notes: [ready("big", 90_000_000n)], transferError: new Error("proof rejected") });
  await assert.rejects(() => poolSend(ADDR, input(25_000_000n), t.deps), /proof rejected/);
  assert.equal(t.posts.filter((p) => p.to === RECIP_PUB).length, 0);
  assert.equal(statusOf("big"), "ready", "source back to ready");
  assert.equal(statusOf(t.transfers[0].changeNote.secret), "failed");
  assert.deepEqual(balanceByToken(ADDR), { 1: 90_000_000n });
  assert.equal(listOutgoing(ADDR)[0].state, "dead");
});

test("rollback leaves a source that was found spent mid-send as spent", async () => {
  const t = setup({
    notes: [ready("big", 90_000_000n)],
    duringTransfer: () => updateNote(ADDR, "big", { status: "spent" }),
    transferError: new Error("nullifier used"),
  });
  await assert.rejects(() => poolSend(ADDR, input(25_000_000n), t.deps), /nullifier used/);
  assert.equal(statusOf("big"), "spent");
  assert.equal(statusOf(t.transfers[0].changeNote.secret), "failed", "the rest is still rolled back");
  assert.deepEqual(balanceByToken(ADDR), {});
});

test("a failed backup aborts before any transfer and rolls back", async () => {
  const t = setup({ notes: [ready("big", 90_000_000n)], failBackup: true });
  await assert.rejects(() => poolSend(ADDR, input(25_000_000n), t.deps), /registry down/);
  assert.equal(t.transfers.length, 0, "nothing submitted");
  assert.equal(statusOf("big"), "ready");
  assert.deepEqual(balanceByToken(ADDR), { 1: 90_000_000n });
});

test("explicit source is never topped up", async () => {
  const t = setup({ notes: [ready("small", 10_000_000n)] });
  await assert.rejects(
    () => poolSend(ADDR, { ...input(25_000_000n), sourceSecret: "small" }, t.deps),
    /exceeds the note/
  );
});

test("tx lands but the client times out: both output secrets are recoverable", async () => {
  const t = setup({
    notes: [ready("big", 90_000_000n)],
    transferError: new TxOutcomeUnknown("transact not confirmed yet", "tx-maybe"),
  });
  await assert.rejects(() => poolSend(ADDR, input(25_000_000n), t.deps), SendUnconfirmed);
  const { recipientNote, changeNote } = t.transfers[0];

  // Locally: nothing rolled back.
  const out = listOutgoing(ADDR);
  assert.equal(out.length, 1);
  assert.equal(out[0].state, "in-flight");
  assert.equal(out[0].recipientNote.secret, recipientNote.secret);
  assert.equal(out[0].txHash, "tx-maybe");
  assert.equal(statusOf(changeNote.secret), "pending");
  assert.equal(statusOf("big"), "sending");

  // And from the registry alone, on an empty browser.
  const backups = t.posts.filter((p) => p.to === OWNER_PUB).map((p) => p.payload);
  mem.clear();
  await recoverPoolNotes(ADDR, {
    fetchPayloads: async () => backups,
    isSpent: async () => false,
    getPathIndices: async () => [1, 0, 1],
  });
  const restoredChange = listNotes(ADDR).find((s) => s.note.secret === changeNote.secret);
  assert.equal(restoredChange?.note.value, 65_000_000n);
  assert.equal(restoredChange?.status, "ready");
  assert.equal(
    listNotes(ADDR).some((s) => s.note.secret === recipientNote.secret),
    false,
    "the recipient's note is never counted as the sender's balance"
  );
  const restoredOut = listOutgoing(ADDR);
  assert.equal(restoredOut.length, 1);
  assert.equal(noteCommitment(restoredOut[0].recipientNote), noteCommitment(recipientNote));
  assert.equal(restoredOut[0].recipientPubKeyHex, RECIP_PUB);

  // Once the chain shows the recipient leaf, reconciliation delivers it.
  const delivered: { payload: ClaimPayload; to: string }[] = [];
  await reconcilePool(
    ADDR,
    chain({
      getPathIndices: async () => [1, 0, 1],
      postNote: async (payload, to) => void delivered.push({ payload, to }),
    })
  );
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].to, RECIP_PUB);
  assert.equal(delivered[0].payload.secret, recipientNote.secret);
  assert.equal(listOutgoing(ADDR)[0].state, "delivered");
});

test("recipient delivery fails, the send still succeeds, and a retry delivers once", async () => {
  const t = setup({ notes: [ready("big", 90_000_000n)], failDeliver: true });
  const r = await poolSend(ADDR, input(25_000_000n), t.deps);
  assert.equal(r.txHash, "transfer-tx");
  assert.equal(r.delivered, false);
  assert.equal(statusOf("big"), "spent");
  assert.equal(listOutgoing(ADDR)[0].state, "landed");

  const delivered: { payload: ClaimPayload; to: string }[] = [];
  let down = true;
  const deps = chain({
    postNote: async (payload, to) => {
      if (down) throw new Error("backend down");
      delivered.push({ payload, to });
    },
  });
  const first = await reconcilePool(ADDR, deps);
  assert.equal(first.undelivered, 1);
  assert.equal(listOutgoing(ADDR)[0].state, "landed", "still queued after a failed retry");

  down = false;
  const second = await reconcilePool(ADDR, deps);
  assert.equal(second.delivered, 1);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].to, RECIP_PUB);
  assert.equal(delivered[0].payload.secret, t.transfers[0].recipientNote.secret);
  assert.equal(delivered[0].payload.amount, 25_000_000);

  await reconcilePool(ADDR, deps);
  assert.equal(delivered.length, 1, "not delivered twice");
});

test("the source note is not reusable while its send is in flight", async () => {
  let picked: StoredNote | undefined = ready("x", 1n);
  let concurrent: unknown;
  let nested = false;
  const t = setup({
    notes: [ready("only", 90_000_000n)],
    duringTransfer: async () => {
      if (nested) return; // only probe from the outer send
      nested = true;
      picked = pickSource(listNotes(ADDR), TOKEN, 1n);
      concurrent = await poolSend(ADDR, input(1_000_000n), t.deps).catch((e) => e);
    },
    transferError: new TxOutcomeUnknown("transact not confirmed yet"),
  });
  await assert.rejects(() => poolSend(ADDR, input(25_000_000n), t.deps), SendUnconfirmed);
  assert.equal(picked, undefined, "no covering note offered mid-flight");
  assert.ok(concurrent instanceof NoCoveringNote, "a second send cannot pick it");
  assert.equal(t.transfers.length, 1);
  // Still locked after the unknown outcome.
  assert.equal(pickSource(listNotes(ADDR), TOKEN, 1n), undefined);
  assert.equal(statusOf("only"), "sending");
});

test("an in-flight send that never lands releases its source after the window", async () => {
  const t = setup({
    notes: [ready("only", 90_000_000n)],
    transferError: new TxOutcomeUnknown("transact not confirmed yet"),
  });
  await assert.rejects(() => poolSend(ADDR, input(25_000_000n), t.deps), SendUnconfirmed);
  const change = t.transfers[0].changeNote.secret;

  // Inside the window: nothing is decided.
  await reconcilePool(ADDR, chain({ now: () => Date.parse(T0) + IN_FLIGHT_EXPIRY_MS - 1 }));
  assert.equal(statusOf("only"), "sending");

  // Past it, nullifier unused, no leaf: the tx is dead.
  const r = await reconcilePool(ADDR, chain({ now: () => Date.parse(T0) + IN_FLIGHT_EXPIRY_MS + 1 }));
  assert.equal(r.released, 1);
  assert.equal(statusOf("only"), "ready");
  assert.equal(statusOf(change), "failed");
  assert.deepEqual(balanceByToken(ADDR), { 1: 90_000_000n });
});

test("an in-flight send that landed marks the source spent and promotes the change", async () => {
  const t = setup({
    notes: [ready("only", 90_000_000n)],
    transferError: new TxOutcomeUnknown("transact not confirmed yet"),
  });
  await assert.rejects(() => poolSend(ADDR, input(25_000_000n), t.deps), SendUnconfirmed);
  const r = await reconcilePool(ADDR, chain({ getPathIndices: async () => [0, 1] }));
  assert.equal(statusOf("only"), "spent");
  assert.equal(statusOf(t.transfers[0].changeNote.secret), "ready");
  assert.equal(r.delivered, 1);
});
