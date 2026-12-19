// Reconciliation of outgoing sends against the chain.
//
// pool_send.test.ts covers one send's whole life. This covers what reconcile
// does across SEVERAL sends sharing a note, and records restored on a fresh
// browser, which is where the state machine stops being obvious.

import { test, beforeEach } from "node:test";
import { strict as assert } from "node:assert";
import { noteCommitment, type PoolNote } from "./pool_note";
import {
  addNote,
  addOutgoing,
  listNotes,
  listOutgoing,
  updateNote,
  type OutgoingSend,
  type StoredNote,
} from "./pool_wallet";
import {
  IN_FLIGHT_EXPIRY_MS,
  OUTGOING_WATCH_MS,
  reconcilePool,
  type ReconcileDeps,
} from "./pool_reconcile";

const mem = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
} as Storage;

const ADDR = "GSENDER";
const TOKEN = 1;
const RECIP_PUB = "bb".repeat(32);
const T0 = Date.parse("2026-10-03T00:00:00.000Z");

beforeEach(() => mem.clear());

const note = (secret: string, value: bigint): PoolNote => ({
  secret,
  recipientDigest: "42",
  value,
  tokenId: TOKEN,
});

const stored = (secret: string, value: bigint, status: StoredNote["status"]): StoredNote => ({
  note: note(secret, value),
  status,
  createdAt: new Date(T0).toISOString(),
});

/** An in-flight send of `recipientSecret`, spending `sourceSecret`. */
const outgoing = (
  recipientSecret: string,
  sourceSecret: string | undefined,
  startedAt: number
): OutgoingSend => ({
  recipientNote: note(recipientSecret, 25_000_000n),
  recipientPubKeyHex: RECIP_PUB,
  recipientHandle: "github:alice",
  sourceSecret,
  state: "in-flight",
  startedAt: new Date(startedAt).toISOString(),
});

const chain = (over: Partial<ReconcileDeps> = {}): ReconcileDeps => ({
  getPathIndices: async () => null,
  isSpent: async () => false,
  postNote: async () => {},
  now: () => T0 + 60_000,
  ...over,
});

const statusOf = (secret: string) =>
  listNotes(ADDR).find((s) => s.note.secret === secret)?.status;
const stateOf = (secret: string) =>
  listOutgoing(ADDR).find((o) => o.recipientNote.secret === secret)?.state;

test("releasing a source finishes the record, so it cannot fire twice", async () => {
  addNote(ADDR, stored("1001", 90_000_000n, "sending"));
  addOutgoing(ADDR, outgoing("2001", "1001", T0));

  const r = await reconcilePool(ADDR, chain({ now: () => T0 + IN_FLIGHT_EXPIRY_MS + 1 }));

  assert.equal(r.released, 1);
  assert.equal(statusOf("1001"), "ready", "a send that never landed releases its source");
  assert.equal(stateOf("2001"), "dead", "and the record is done, well before the 7-day watch");
});

test("a stale record does not release a source a later send is spending", async () => {
  // Send A died and released "1001" (the state the previous test leaves behind).
  addNote(ADDR, stored("1001", 90_000_000n, "sending"));
  addOutgoing(ADDR, outgoing("2001", "1001", T0));
  await reconcilePool(ADDR, chain({ now: () => T0 + IN_FLIGHT_EXPIRY_MS + 1 }));
  assert.equal(statusOf("1001"), "ready", "precondition");

  // Send B picks the released note up. It is in flight and must stay locked.
  const later = T0 + 60 * 60_000;
  addOutgoing(ADDR, outgoing("2002", "1001", later));
  updateNote(ADDR, "1001", { status: "sending" });
  assert.equal(statusOf("1001"), "sending", "precondition");

  // Far past send A's window, well inside send B's.
  const r = await reconcilePool(ADDR, chain({ now: () => later + 60_000 }));

  assert.equal(r.released, 0, "nothing to release: A is finished, B is still live");
  assert.equal(statusOf("1001"), "sending", "send B's source stays locked");
});

test("a record with no local source keeps its full watch window", async () => {
  // What recoverPoolNotes restores on a fresh browser: no sourceSecret, so
  // there is nothing to decide from and the recipient leaf is all we can wait
  // for. Killing these at IN_FLIGHT_EXPIRY_MS would strand the delivery.
  addOutgoing(ADDR, outgoing("2003", undefined, T0));

  await reconcilePool(ADDR, chain({ now: () => T0 + IN_FLIGHT_EXPIRY_MS + 1 }));
  assert.equal(stateOf("2003"), "in-flight", "still watched past the in-flight window");

  const posted: string[] = [];
  const r = await reconcilePool(
    ADDR,
    chain({
      now: () => T0 + OUTGOING_WATCH_MS - 1,
      getPathIndices: async () => [0, 1],
      postNote: async (_p, to) => void posted.push(to),
    })
  );
  assert.equal(stateOf("2003"), "delivered", "its leaf appeared, so it delivers");
  assert.equal(r.delivered, 1);
  assert.deepEqual(posted, [RECIP_PUB]);
});

test("a landed send marks its source spent and is no longer in flight", async () => {
  addNote(ADDR, stored("1001", 90_000_000n, "sending"));
  addOutgoing(ADDR, { ...outgoing("2004", "1001", T0), txHash: "abc123" });

  await reconcilePool(
    ADDR,
    chain({
      getPathIndices: async (c) => (c === noteCommitment(note("2004", 25_000_000n)) ? [1, 0] : null),
    })
  );

  assert.equal(statusOf("1001"), "spent");
  assert.equal(stateOf("2004"), "delivered");
});
