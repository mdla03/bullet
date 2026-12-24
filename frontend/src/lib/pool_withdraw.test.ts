import { test, beforeEach } from "node:test";
import { strict as assert } from "node:assert";
import type { PoolNote } from "./pool_note";
import { addNote, balanceByToken, listNotes } from "./pool_wallet";
import { WITHDRAW_ALREADY_LEFT, WITHDRAW_UNCONFIRMED, settleWithdrawError } from "./pool_withdraw";
import { TxOutcomeUnknown } from "./tx_submit";

const store = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
} as Storage;

const ADDR = "GOWNER";
const noteA: PoolNote = { secret: "1111", recipientDigest: "42", value: 50_000_000n, tokenId: 1 };
const noteB: PoolNote = { secret: "2222", recipientDigest: "42", value: 7_000_000n, tokenId: 0 };
const statusOf = (n: PoolNote) => listNotes(ADDR).find((s) => s.note.secret === n.secret)?.status;
const contractError = new Error("HostError: Error(Contract, #6)");

beforeEach(() => {
  store.clear();
  for (const note of [noteA, noteB]) {
    addNote(ADDR, { note, status: "ready", createdAt: "2026-10-01T00:00:00Z" });
  }
});

test("definite error on a note already spent on-chain marks only that note spent", async () => {
  const msg = await settleWithdrawError(ADDR, noteA, contractError, async (n) => n.secret === "1111");
  assert.equal(msg, WITHDRAW_ALREADY_LEFT);
  assert.equal(statusOf(noteA), "spent");
  assert.deepEqual(balanceByToken(ADDR), { 0: 7_000_000n });
});

test("definite error on an unspent note shows the error and keeps the note ready", async () => {
  const msg = await settleWithdrawError(ADDR, noteA, contractError, async () => false);
  assert.equal(msg, contractError.message);
  assert.equal(statusOf(noteA), "ready");
});

test("a failed spent check shows the original error and keeps the note ready", async () => {
  const msg = await settleWithdrawError(ADDR, noteA, contractError, async () => {
    throw new Error("rpc down");
  });
  assert.equal(msg, contractError.message);
  assert.equal(statusOf(noteA), "ready");
});

test("an unknown outcome names Refresh and never locks the note", async () => {
  const msg = await settleWithdrawError(ADDR, noteA, new TxOutcomeUnknown("t/o", "h1"), async () => false);
  assert.equal(msg, WITHDRAW_UNCONFIRMED);
  assert.match(msg, /Press Refresh/);
  assert.equal(statusOf(noteA), "ready");
});
