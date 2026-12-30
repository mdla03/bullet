import { test, beforeEach } from "node:test";
import { strict as assert } from "node:assert";
import type { ClaimPayload } from "./claim_link";
import { noteCommitment, noteNullifier, type PoolNote } from "./pool_note";
import { recoverPoolNotes, selfNotePayload, type RecoverDeps } from "./pool_recover";
import { addNote, listNotes, balanceByToken } from "./pool_wallet";

const store = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
} as Storage;

const ADDR = "GOWNER";
beforeEach(() => store.clear());

// Distinct non-zero values so a mixup between notes is detectable.
const noteA: PoolNote = { secret: "1111", recipientDigest: "42", value: 50_000_000n, tokenId: 1 };
const noteB: PoolNote = { secret: "2222", recipientDigest: "42", value: 7_000_000n, tokenId: 0 };
const noteC: PoolNote = { secret: "3333", recipientDigest: "42", value: 123n, tokenId: 2 };

const deps = (payloads: ClaimPayload[], over: Partial<RecoverDeps> = {}): RecoverDeps => ({
  fetchPayloads: async () => payloads,
  isSpent: async () => false,
  getPathIndices: async () => [1, 0, 1], // leaf index 5
  ...over,
});

test("empty storage + registry self notes -> restored with right values", async () => {
  const r = await recoverPoolNotes(ADDR, deps([noteA, noteB].map(selfNotePayload)));
  assert.equal(r.added, 2);
  const got = listNotes(ADDR);
  assert.equal(got.length, 2);
  const a = got.find((s) => s.note.secret === "1111")!;
  assert.equal(a.note.value, 50_000_000n);
  assert.equal(a.note.tokenId, 1);
  assert.equal(a.note.recipientDigest, "42");
  assert.equal(a.note.leafIndex, 5);
  assert.equal(a.status, "ready");
  assert.deepEqual(balanceByToken(ADDR), { 1: 50_000_000n, 0: 7_000_000n });
});

test("importing twice adds no duplicates", async () => {
  const d = deps([noteA, noteB].map(selfNotePayload));
  await recoverPoolNotes(ADDR, d);
  const second = await recoverPoolNotes(ADDR, d);
  assert.equal(second.added, 0);
  assert.equal(listNotes(ADDR).length, 2);
});

test("a duplicate inside one registry batch is imported once", async () => {
  const p = selfNotePayload(noteA);
  await recoverPoolNotes(ADDR, deps([p, p]));
  assert.equal(listNotes(ADDR).length, 1);
});

test("spent nullifier -> restored as spent, not in balance", async () => {
  const spentNull = noteNullifier(noteB);
  const r = await recoverPoolNotes(
    ADDR,
    deps([noteA, noteB].map(selfNotePayload), {
      isSpent: async (n) => noteNullifier(n) === spentNull,
    })
  );
  assert.equal(r.markedSpent, 1);
  const b = listNotes(ADDR).find((s) => s.note.secret === "2222")!;
  assert.equal(b.status, "spent");
  assert.equal(listNotes(ADDR).find((s) => s.note.secret === "1111")!.status, "ready");
  assert.deepEqual(balanceByToken(ADDR), { 1: 50_000_000n });
});

test("no leaf on the indexer yet -> stays pending", async () => {
  await recoverPoolNotes(ADDR, deps([selfNotePayload(noteC)], { getPathIndices: async () => null }));
  const c = listNotes(ADDR)[0];
  assert.equal(c.status, "pending");
  assert.equal(c.note.leafIndex, undefined);
});

test("a locally held note spent elsewhere is reconciled to spent", async () => {
  await recoverPoolNotes(ADDR, deps([selfNotePayload(noteA)]));
  assert.equal(listNotes(ADDR)[0].status, "ready");
  await recoverPoolNotes(ADDR, deps([selfNotePayload(noteA)], { isSpent: async () => true }));
  assert.equal(listNotes(ADDR).length, 1);
  assert.equal(listNotes(ADDR)[0].status, "spent");
});

test("registry down: a local ready note spent on-chain is still marked spent", async () => {
  for (const note of [noteA, noteB]) {
    addNote(ADDR, { note, status: "ready", createdAt: "2026-10-01T00:00:00Z" });
  }
  await assert.rejects(
    () =>
      recoverPoolNotes(
        ADDR,
        deps([], {
          fetchPayloads: async () => {
            throw new Error("registry down");
          },
          isSpent: async (n) => n.secret === "1111",
        })
      ),
    /registry down/
  );
  assert.equal(listNotes(ADDR).find((s) => s.note.secret === "1111")!.status, "spent");
  assert.deepEqual(balanceByToken(ADDR), { 0: 7_000_000n });
});

test("non-pool payloads are ignored; commitment is what dedupes", async () => {
  const claim: ClaimPayload = { secret: "ab", recipientDigest: "1", amount: 5, kind: "claim" };
  await recoverPoolNotes(ADDR, deps([claim, selfNotePayload(noteA)]));
  assert.equal(listNotes(ADDR).length, 1);
  assert.equal(noteCommitment(listNotes(ADDR)[0].note), noteCommitment(noteA));
});
