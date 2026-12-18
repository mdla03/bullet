import { test } from "node:test";
import { strict as assert } from "node:assert";
import { NoCoveringNote, poolSend, type PoolSendDeps, type PoolSendInput } from "./pool_send";
import type { PoolNote } from "./pool_note";
import type { StoredNote } from "./pool_wallet";
import type { ClaimPayload } from "./claim_link";

const TOKEN = 1;
const OWNER_PUB = "aa".repeat(32);
const RECIP_PUB = "bb".repeat(32);

function setup(opts: {
  notes?: StoredNote[];
  failBackup?: boolean;
  failTransfer?: boolean;
} = {}) {
  const log: string[] = [];
  const store: StoredNote[] = [...(opts.notes ?? [])];
  const posts: { payload: ClaimPayload; to: string }[] = [];
  const transfers: { source: PoolNote; value: bigint }[] = [];
  const deps: PoolSendDeps = {
    listNotes: () => store,
    addNote: (e) => void store.push(e),
    updateNote: (secret, patch) => {
      const i = store.findIndex((s) => s.note.secret === secret);
      store[i] = { ...store[i], ...patch };
    },
    postNote: async (payload, to) => {
      const selfBackup = to === OWNER_PUB;
      log.push(selfBackup ? "backup" : "deliver");
      if (selfBackup && opts.failBackup) throw new Error("registry down");
      posts.push({ payload, to });
    },
    transfer: async (source, recipientDigest, value, ownerDigest) => {
      log.push("transfer");
      transfers.push({ source, value });
      if (opts.failTransfer) throw new Error("proof rejected");
      return {
        txHash: "transfer-tx",
        recipientNote: { secret: "rcpt", recipientDigest, value, tokenId: source.tokenId },
        changeNote:
          source.value > value
            ? { secret: "chg", recipientDigest: ownerDigest, value: source.value - value, tokenId: source.tokenId }
            : undefined,
      };
    },
    digestFor: (pub) => `digest-${pub.slice(0, 2)}`,
    now: () => "2026-10-03T00:00:00Z",
  };
  return { deps, log, store, posts, transfers };
}

const ready = (secret: string, value: bigint): StoredNote => ({
  note: { secret, recipientDigest: "digest-aa", value, tokenId: TOKEN, leafIndex: 3 },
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

test("pool covers the amount: no funding, one transact, recipient note posted", async () => {
  const t = setup({ notes: [ready("big", 90_000_000n), ready("small", 30_000_000n)] });
  const steps: string[] = [];
  await poolSend(input(25_000_000n), t.deps, (s) => steps.push(s));
  assert.equal(t.transfers.length, 1);
  assert.equal(t.transfers[0].source.secret, "small", "uses the smallest covering note");
  assert.deepEqual(t.log, ["transfer", "backup", "deliver"]);
  const delivered = t.posts.filter((p) => p.to === RECIP_PUB);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].payload.amount, 25_000_000);
  assert.equal(delivered[0].payload.recipientHandle, "github:alice");
  assert.deepEqual(steps, ["preparing", "proving", "delivering"]);
  assert.equal(t.store.find((s) => s.note.secret === "small")?.status, "spent");
});

test("shortfall: throws NoCoveringNote and makes no transfer or post calls", async () => {
  // 11 held does not cover 25 as a single input; poolSend must never top up.
  const t = setup({ notes: [ready("part", 11_000_000n), ready("other", 12_000_000n)] });
  await assert.rejects(() => poolSend(input(25_000_000n), t.deps), NoCoveringNote);
  assert.deepEqual(t.log, []);
  assert.equal(t.transfers.length, 0);
  assert.equal(t.posts.length, 0);
  assert.equal(t.store.length, 2, "no note added");
});

test("a pending or wrong-token note does not count as covering", async () => {
  const pending: StoredNote = { ...ready("pend", 90_000_000n), status: "pending" };
  const other: StoredNote = ready("tok", 80_000_000n);
  other.note.tokenId = 0;
  const t = setup({ notes: [pending, other] });
  await assert.rejects(() => poolSend(input(25_000_000n), t.deps), NoCoveringNote);
  assert.deepEqual(t.log, []);
});

test("transact fails: no recipient note is posted", async () => {
  const t = setup({ notes: [ready("big", 90_000_000n)], failTransfer: true });
  await assert.rejects(() => poolSend(input(25_000_000n), t.deps), /proof rejected/);
  assert.equal(t.transfers.length, 1);
  assert.equal(t.posts.filter((p) => p.to === RECIP_PUB).length, 0);
  assert.equal(t.store.find((s) => s.note.secret === "big")?.status, "ready", "source not marked spent");
});

test("a failed change backup is reported, not thrown, and delivery still happens", async () => {
  const t = setup({ notes: [ready("big", 90_000_000n)], failBackup: true });
  const r = await poolSend(input(25_000_000n), t.deps);
  assert.equal(r.changeBackupFailed, true);
  assert.equal(t.posts.filter((p) => p.to === RECIP_PUB).length, 1);
});

test("explicit source is never topped up", async () => {
  const t = setup({ notes: [ready("small", 10_000_000n)] });
  await assert.rejects(
    () => poolSend({ ...input(25_000_000n), sourceSecret: "small" }, t.deps),
    /exceeds the note/
  );
});
