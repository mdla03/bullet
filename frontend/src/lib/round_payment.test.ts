import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Keypair, StrKey } from "@stellar/stellar-base";
import { Account, rpc } from "@stellar/stellar-sdk";
import nacl from "tweetnacl";
import { computeCommitment } from "./commitment";
import type { SubmittedTx } from "./deposit";
import {
  archiveSettled,
  checkPayment,
  depositOutcome,
  listOtherRecords,
  listRecords,
  needsLink,
  payOne,
  requireSender,
  retryDelivery,
  runExclusive,
  type CheckDeps,
  type PayDeps,
  type Payee,
  type PaymentRecord,
  type TxReply,
} from "./round_payment";
import type { SavedRecord } from "./round_store";
import { TxOutcomeUnknown } from "./tx_submit";

const mem = new Map<string, string>();
/** Throws from the nth write on, like a full disk quota. */
let failWritesFrom = Infinity;
let writes = 0;
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  get length() {
    return mem.size;
  },
  key: (i: number) => [...mem.keys()][i] ?? null,
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => {
    if (++writes >= failWritesFrom) throw new Error("QuotaExceededError");
    mem.set(k, v);
  },
} as Storage;
/** The on-disk copy. It keeps what localStorage loses in a crash. */
const disk = new Map<string, SavedRecord>();
let failSavesFrom = Infinity;
let saves = 0;
const store = {
  load: async () => structuredClone([...disk.values()]),
  save: async (sender: string, records: PaymentRecord[]) => {
    const copy = structuredClone(records);
    await new Promise((r) => setImmediate(r));
    if (++saves >= failSavesFrom) throw new Error("not on disk");
    for (const record of copy) disk.set(record.payload.secret, { sender, record });
  },
};
beforeEach(() => {
  mem.clear();
  disk.clear();
  saves = 0;
  failSavesFrom = Infinity;
  writes = 0;
  failWritesFrom = Infinity;
});

const ADDR = "GSENDER";
const TX: SubmittedTx = { hash: "h1", expiresAt: 1_000_000, afterLedger: 500 };
const PUB = Buffer.from(nacl.sign.keyPair().publicKey).toString("hex");
const CUSTODY = { custodyStellarAddress: Keypair.random().publicKey(), custodySecret: "SCUSTODY" };
const alice: Payee = { line: 3, stroops: 25_000_001n, tokenId: 2, handle: "github:alice", address: "GA", pubKeyHex: PUB };
const dev: Payee = { line: 4, stroops: 70n, tokenId: 1, handle: "github:some-dev" };

function setup(over: Partial<PayDeps & CheckDeps> = {}) {
  const log = { deposits: [] as unknown[][], notes: [] as string[], commits: [] as string[], prepares: 0, paid: 0, signed: 0, submitted: 0 };
  const deps: PayDeps & CheckDeps = {
    store,
    contractId: "C1",
    prepareInvite: async () => (log.prepares++, CUSTODY),
    signTx: async (x) => (log.signed++, x),
    // Same order as depositNote: onSubmitting, sign, submit.
    deposit: async (commitment, amount, signTx, tokenId, onSubmitting) => {
      log.deposits.push([commitment, amount, tokenId]);
      await onSubmitting(TX);
      await signTx("xdr");
      log.submitted++;
      return TX.hash;
    },
    postNote: async (p) => void log.notes.push(p.secret),
    commitInvite: async (r) => void log.commits.push(r.handle),
    onPaid: () => void log.paid++,
    getTx: async () => ({ status: "NOT_FOUND", latestLedgerCloseTime: "1", oldestLedger: 1 }),
    isIndexed: async () => false,
    ...over,
  };
  return { deps, log };
}
const only = () => {
  const all = listRecords(ADDR);
  assert.equal(all.length, 1);
  return all[0];
};
const expired: TxReply = { status: "NOT_FOUND", latestLedgerCloseTime: "1000061", oldestLedger: 501 };

test("a registered payment deposits the exact amount, token and commitment, then delivers", async () => {
  const { deps, log } = setup();
  const res = await payOne(ADDR, alice, deps);
  assert.equal(res.status, "sent");
  const r = only();
  assert.equal(r.status, "sent");
  assert.equal(r.payload.amount, 25_000_001);
  const commitment = BigInt(
    computeCommitment(BigInt("0x" + r.payload.secret).toString(), r.payload.recipientDigest, "25000001", "2")
  );
  assert.deepEqual(log.deposits, [[commitment, 25_000_001n, 2]]);
  assert.deepEqual(log.notes, [r.payload.secret]);
  assert.equal(log.paid, 1);
  assert.equal(needsLink(r), false);
});

test("everything needed to claim is saved before the deposit, and the hash before the wallet prompt", async () => {
  const at: string[] = [];
  const { deps } = setup({
    deposit: async (_c, _a, signTx, _t, onSubmitting) => {
      const r = only();
      assert.equal(r.status, "sending");
      assert.match(r.payload.secret, /^00[0-9a-f]{62}$/);
      assert.equal(r.payload.amount, 70);
      assert.equal(r.payload.tokenId, 1);
      assert.deepEqual(r.delivery, { kind: "invite", ...CUSTODY });
      at.push("deposit");
      await onSubmitting(TX);
      await signTx("x");
      return TX.hash;
    },
    signTx: async (x) => {
      assert.deepEqual(only().tx, TX);
      at.push("sign");
      return x;
    },
  });
  assert.equal((await payOne(ADDR, dev, deps)).status, "sent");
  assert.deepEqual(at, ["deposit", "sign"]);
});

test("no deposit when the payment cannot be saved", async () => {
  failWritesFrom = 1;
  const { deps, log } = setup();
  const res = await payOne(ADDR, alice, deps);
  assert.deepEqual([res.status, res.stop], ["failed", true]);
  assert.match(res.error!, /could not save/);
  assert.equal(log.deposits.length, 0);
});

test("nothing is signed or submitted when the hash cannot be saved", async () => {
  failWritesFrom = 2;
  const { deps, log } = setup();
  const res = await payOne(ADDR, alice, deps);
  assert.deepEqual([res.status, res.stop], ["failed", true]);
  assert.deepEqual([log.signed, log.submitted], [0, 0]);
});

test("a failed code download pays nothing, saves nothing and sets up no invite", async () => {
  const { deps, log } = setup();
  const offline = async () => Promise.reject(new Error("Loading chunk failed"));
  for (const payee of [alice, dev])
    assert.deepEqual(await payOne(ADDR, payee, deps, offline), { status: "failed", error: "Loading chunk failed", stop: true });
  assert.deepEqual([writes, mem.size, log.prepares, log.deposits.length], [0, 0, 0, 0]);
});

test("unreadable saved payments are never overwritten", async () => {
  mem.set(`bullet.round.${ADDR}`, "{broken");
  const { deps, log } = setup();
  assert.equal((await payOne(ADDR, alice, deps)).stop, true);
  assert.equal(log.deposits.length, 0);
  assert.equal(mem.get(`bullet.round.${ADDR}`), "{broken");
});

test("a paid row stays paid when saving fails afterwards, and the stored record can be settled", async () => {
  failWritesFrom = 3;
  const { deps, log } = setup({ getTx: async () => ({ ...expired, status: "SUCCESS" }) });
  assert.equal((await payOne(ADDR, alice, deps)).status, "sent");
  assert.deepEqual([only().status, only().tx], ["sending", TX]);
  failWritesFrom = Infinity;
  await checkPayment(ADDR, only().payload.secret, deps);
  assert.equal(only().status, "sent");
  assert.equal(log.submitted, 1);
});

test("a failed delivery is undelivered, and retrying it never deposits", async () => {
  let down = true;
  const { deps, log } = setup({
    postNote: async () => {
      if (down) throw new Error("inbox delivery failed: 429");
    },
  });
  const res = await payOne(ADDR, alice, deps);
  assert.equal(res.status, "undelivered");
  assert.equal(res.stop, undefined);
  const id = only().payload.secret;
  assert.equal(needsLink(only()), true);
  assert.equal((await retryDelivery(ADDR, id, deps)).status, "undelivered");
  down = false;
  assert.equal((await retryDelivery(ADDR, id, deps)).status, "sent");
  assert.equal(only().status, "sent");
  assert.equal(log.deposits.length, 1);
});

test("an invite commit network error leaves the payment undelivered with its custody details", async () => {
  const { deps, log } = setup({
    commitInvite: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  assert.equal((await payOne(ADDR, dev, deps)).status, "undelivered");
  assert.deepEqual(only().delivery, { kind: "invite", ...CUSTODY });
  assert.equal(log.deposits.length, 1);
  const retry = setup();
  await retryDelivery(ADDR, only().payload.secret, retry.deps);
  assert.deepEqual(retry.log.commits, ["github:some-dev"]);
  assert.equal(retry.log.deposits.length, 0);
});

test("a recipient without a Bullet key is undelivered, not sent", async () => {
  const { deps, log } = setup();
  const res = await payOne(ADDR, { ...alice, address: Keypair.random().publicKey(), pubKeyHex: undefined }, deps);
  assert.equal(res.status, "undelivered");
  assert.equal(needsLink(only()), true);
  assert.equal(log.notes.length, 0);
});

test("a sent invite still needs its link shared", async () => {
  const { deps } = setup();
  await payOne(ADDR, dev, deps);
  assert.equal(only().status, "sent");
  assert.equal(needsLink(only()), true);
});

const unknown: PayDeps["deposit"] = async (_c, _a, signTx, _t, onSubmitting) => {
  await onSubmitting(TX);
  await signTx("x");
  throw new TxOutcomeUnknown("lost");
};

test("an unknown outcome stops the round and keeps the hash and secret", async () => {
  const { deps } = setup({ deposit: unknown });
  const res = await payOne(ADDR, alice, deps);
  assert.deepEqual([res.status, res.stop], ["unconfirmed", true]);
  assert.deepEqual([only().status, only().tx], ["unconfirmed", TX]);
  assert.match(res.error!, /did not confirm/);
  assert.equal(only().payload.secret.length, 64);
});

test("checking an unknown outcome never deposits, and delivers once it landed", async () => {
  await payOne(ADDR, alice, setup({ deposit: unknown }).deps);
  const id = only().payload.secret;
  const undecided = setup();
  assert.equal((await checkPayment(ADDR, id, undecided.deps)).status, "unconfirmed");
  assert.equal((await retryDelivery(ADDR, id, undecided.deps)).status, "unconfirmed");
  assert.equal(undecided.log.notes.length, 0);
  const rpcDown = setup({ getTx: async () => Promise.reject(new Error("503")), isIndexed: async () => Promise.reject(new Error("503")) });
  assert.equal((await checkPayment(ADDR, id, rpcDown.deps)).status, "unconfirmed");
  const landed = setup({ getTx: async () => ({ ...expired, status: "SUCCESS" }) });
  assert.equal((await checkPayment(ADDR, id, landed.deps)).status, "sent");
  assert.deepEqual([landed.log.notes, landed.log.paid], [[id], 1]);
  for (const s of [undecided, rpcDown, landed]) assert.equal(s.log.deposits.length, 0);
});

test("the indexer can confirm a deposit the RPC node has forgotten, but not rule one out", async () => {
  await payOne(ADDR, alice, setup({ deposit: unknown }).deps);
  const id = only().payload.secret;
  const forgotten = async () => ({ ...expired, oldestLedger: 9_000 });
  const gone = setup({ getTx: forgotten });
  assert.equal((await checkPayment(ADDR, id, gone.deps)).status, "undetermined");
  assert.match(only().error!, /cannot tell/);
  assert.deepEqual([only().tx, only().payload.secret, needsLink(only())], [TX, id, true]);
  archiveSettled(ADDR);
  assert.equal(!!only().archived, false);
  // An outage leaves it as it is.
  const down = setup({ getTx: async () => Promise.reject(new Error("503")) });
  assert.equal((await checkPayment(ADDR, id, down.deps)).status, "undetermined");
  assert.equal(gone.log.deposits.length + down.log.deposits.length, 0);
  const asked: string[] = [];
  const yes = setup({ getTx: forgotten, isIndexed: async (c) => (asked.push(c), true) });
  assert.equal((await checkPayment(ADDR, id, yes.deps)).status, "sent");
  const p = only().payload;
  assert.deepEqual(asked, [computeCommitment(BigInt("0x" + id).toString(), p.recipientDigest, "25000001", "2")]);
});

test("an expired or rejected deposit becomes failed", async () => {
  for (const reply of [expired, { ...expired, status: "FAILED" }]) {
    mem.clear();
    await payOne(ADDR, alice, setup({ deposit: unknown }).deps);
    const { deps } = setup({ getTx: async () => reply });
    assert.equal((await checkPayment(ADDR, only().payload.secret, deps)).status, "failed");
  }
});

test("depositOutcome proves absence only from history covering the whole window", async () => {
  const ask = (reply: Partial<TxReply>, tx: Partial<SubmittedTx> = {}) =>
    depositOutcome({ ...TX, ...tx }, async () => ({ ...expired, ...reply }));
  assert.equal(await ask({}), "absent");
  assert.equal(await ask({ latestLedgerCloseTime: "1000060" }), "unknown", "the window has not clearly closed");
  assert.equal(await ask({ oldestLedger: 502 }), "undecidable", "ledger 501 could have held it");
  assert.equal(await ask({ oldestLedger: 502, latestLedgerCloseTime: "1000060" }), "unknown");
  assert.equal(await ask({ oldestLedger: undefined }), "unknown");
  assert.equal(await ask({}, { expiresAt: 0 }), "unknown", "no time bound");
  assert.equal(await ask({ status: "WEIRD" }), "unknown");
  assert.equal(await ask({ latestLedgerCloseTime: undefined }), "unknown");
  // Ingested between the node's lookup and its range read: only visible next time.
  const replies = [expired, { ...expired, status: "SUCCESS" }];
  assert.equal(await depositOutcome(TX, async () => replies.shift()!), "landed");
});

test("a payment interrupted before the wallet prompt was never sent", async () => {
  const { deps } = setup({ deposit: () => new Promise(() => {}) });
  void payOne(ADDR, alice, deps);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual([only().status, only().tx], ["sending", undefined]);
  assert.equal((await checkPayment(ADDR, only().payload.secret, setup().deps)).status, "failed");
});

test("a rejected prompt or an empty balance stops the round, another failure does not", async () => {
  const pay = async (over: Partial<PayDeps>) => {
    mem.clear();
    const { status, stop, error } = await payOne(ADDR, alice, setup(over).deps);
    return { status, stop, error };
  };
  const reject = (m: string) => async () => Promise.reject(new Error(m));
  assert.deepEqual(await pay({ signTx: reject("declined") }), { status: "failed", stop: true, error: "declined" });
  assert.deepEqual(await pay({ deposit: reject("resulting balance is not within the allowed range") }), {
    status: "failed",
    stop: true,
    error: "Not enough balance to cover this amount.",
  });
  assert.deepEqual(await pay({ deposit: reject("deposit failed: txBadSeq") }), {
    status: "failed",
    stop: false,
    error: "deposit failed: txBadSeq",
  });
});

test("nothing is signed when the saved payment vanished before the prompt", async () => {
  const { deps, log } = setup({
    deposit: async (_c, _a, signTx, _t, onSubmitting) => {
      mem.clear();
      await onSubmitting(TX);
      await signTx("x");
      log.submitted++;
      return TX.hash;
    },
  });
  const res = await payOne(ADDR, alice, deps);
  assert.deepEqual([res.status, res.stop, log.signed, log.submitted], ["failed", true, 0, 0]);
  assert.match(res.error!, /gone from this browser/);
});

test("a refusal after signing is settled by the chain, not by the error", async () => {
  const refused: PayDeps["deposit"] = async (c, a, signTx, t, onSubmitting) => {
    await onSubmitting(TX);
    await signTx("x");
    throw new Error("deposit failed: txBadSeq");
  };
  const pay = async (over: Partial<PayDeps>) => {
    mem.clear();
    const { deps, log } = setup({ deposit: refused, ...over });
    const { status, stop } = await payOne(ADDR, alice, deps);
    assert.equal(only().status, status);
    return [status, stop, log.notes.length];
  };
  assert.deepEqual(await pay({ getTx: async () => ({ ...expired, status: "SUCCESS" }) }), ["sent", undefined, 1]);
  assert.deepEqual(await pay({ getTx: async () => ({ ...expired, status: "FAILED" }) }), ["failed", false, 0]);
  assert.deepEqual(await pay({ getTx: async () => expired }), ["failed", false, 0]);
  assert.deepEqual(await pay({}), ["unconfirmed", true, 0]);
  assert.match(only().error!, /cannot yet tell[\s\S]*two minutes[\s\S]*txBadSeq/);
  assert.deepEqual(await pay({ getTx: async () => Promise.reject(new Error("503")) }), ["unconfirmed", true, 0]);
});

test("payments of other wallets are listed with their sender, and never read as empty", async () => {
  await payOne("GOTHER", alice, setup().deps);
  await payOne(ADDR, dev, setup().deps);
  mem.set("bullet.other.GOTHER", "[]"); // same length as the round prefix
  assert.deepEqual(listOtherRecords(ADDR).map((r) => [r.sender, r.handle]), [["GOTHER", "github:alice"]]);
  mem.set("bullet.round.GOTHER", "{broken");
  assert.throws(() => listOtherRecords(ADDR), /could not be read/);
});

test("the rest of a round needs the wallet that started it", () => {
  requireSender(undefined, "GB");
  requireSender("GA", "GA");
  assert.throws(() => requireSender("GAAAXXXXBBBB", "GB"), /GAAA\.\.\.BBBB\. Reconnect/);
});

test("retrying a failed invite reuses its funded custody account with a new secret", async () => {
  const first = setup({ signTx: async () => Promise.reject(new Error("declined")) });
  await payOne(ADDR, dev, first.deps);
  const old = only().payload.secret;
  const second = setup();
  assert.equal((await payOne(ADDR, dev, second.deps)).status, "sent");
  assert.deepEqual([first.log.prepares, second.log.prepares], [1, 0]);
  const [a, b] = listRecords(ADDR);
  assert.deepEqual([a.payload.secret, a.archived], [old, true]);
  assert.notEqual(b.payload.secret, old);
  // The account now belongs to a paid invite, so another payment gets its own.
  const third = setup();
  await payOne(ADDR, dev, third.deps);
  assert.equal(third.log.prepares, 1);
});

test("a new attempt replaces the failed one to the same person", async () => {
  await payOne(ADDR, alice, setup({ signTx: async () => Promise.reject(new Error("declined")) }).deps);
  await payOne(ADDR, alice, setup().deps);
  assert.deepEqual(listRecords(ADDR).map((r) => [r.status, !!r.archived]), [["failed", true], ["sent", false]]);
});

test("a failed invite setup does not stop the round or save anything", async () => {
  const { deps, log } = setup({ prepareInvite: async () => Promise.reject(new Error("Too many requests")) });
  const res = await payOne(ADDR, dev, deps);
  assert.deepEqual(res, { status: "failed", error: "Too many requests", stop: false });
  assert.equal(log.deposits.length + listRecords(ADDR).length, 0);
});

test("a new round archives finished payments only, and drops nothing", async () => {
  await payOne(ADDR, alice, setup().deps);
  await payOne(ADDR, dev, setup({ commitInvite: async () => Promise.reject(new Error("x")) }).deps);
  await payOne(ADDR, alice, setup({ deposit: unknown }).deps);
  archiveSettled(ADDR);
  assert.deepEqual(
    listRecords(ADDR).map((r) => [r.status, !!r.archived]),
    [["sent", true], ["undelivered", false], ["unconfirmed", false]]
  );
});

/** One lock namespace shared by "tabs", with the ifAvailable behaviour used here. */
function fakeLocks() {
  const held = new Set<string>();
  const request = async (name: string, _o: unknown, cb: (l: unknown) => Promise<unknown>) => {
    if (held.has(name)) return cb(null);
    held.add(name);
    try {
      return await cb({ name });
    } finally {
      held.delete(name);
    }
  };
  return { request } as unknown as LockManager;
}

test("a second start is ignored in the same tab and refused in another", async () => {
  const locks = fakeLocks();
  const busy = { current: false };
  let runs = 0;
  let finish!: () => void;
  const work = async () => {
    runs++;
    await new Promise<void>((r) => (finish = r));
  };
  const getAddress = async () => ADDR;
  const first = runExclusive(busy, locks, store, getAddress, work);
  // Same tick as the first click, before the wallet has answered.
  await runExclusive(busy, fakeLocks(), store, getAddress, async () => void runs++);
  await new Promise((r) => setTimeout(r, 5));
  // Another wallet must wait too: it may be paying the same people.
  await assert.rejects(runExclusive({ current: false }, locks, store, async () => "GOTHER", async () => void runs++), /another tab/);
  assert.equal(runs, 1);
  finish();
  await first;
  assert.equal(busy.current, false);
  await runExclusive(busy, locks, store, getAddress, async () => void runs++);
  assert.equal(runs, 2);
  await assert.rejects(runExclusive(busy, undefined, store, getAddress, work), /cannot guard/);
});

// ---- Surviving a killed browser ----

/** The browser is killed: localStorage goes back to what it had flushed. */
const crash = (flushed?: string) => {
  mem.clear();
  if (flushed) mem.set(`bullet.round.${ADDR}`, flushed);
};
const local = () => mem.get(`bullet.round.${ADDR}`);
const locked = (fn: (address: string, saved: SavedRecord[]) => Promise<void> = async () => {}, from: Pick<typeof store, "load"> = store) =>
  runExclusive({ current: false }, fakeLocks(), from, async () => ADDR, fn);

test("the secret is on disk before the deposit, and the hash before the signature", async () => {
  const at: unknown[] = [];
  const see = (step: string) => {
    const [r] = [...disk.values()].map((s) => s.record);
    at.push([step, r?.payload.secret === only().payload.secret, r?.tx]);
  };
  const { deps } = setup({
    deposit: async (_c, _a, signTx, _t, onSubmitting) => {
      see("deposit");
      await onSubmitting(TX);
      await signTx("x");
      see("submit");
      return TX.hash;
    },
    signTx: async (x) => (see("sign"), x),
  });
  await payOne(ADDR, alice, deps);
  assert.deepEqual(at, [["deposit", true, undefined], ["sign", true, TX], ["submit", true, TX]]);
  assert.deepEqual([...disk.values()], [{ sender: ADDR, record: only() }], "the outcome is on disk too");
});

test("depositNote waits for the hash to be saved before the wallet prompt", async (t) => {
  process.env.NEXT_PUBLIC_CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 1));
  const { depositNote } = await import("./deposit");
  const sender = Keypair.random().publicKey();
  t.mock.method(rpc.Server.prototype, "getAccount", async () => new Account(sender, "1"));
  t.mock.method(rpc.Server.prototype, "prepareTransaction", async (tx: unknown) => tx);
  t.mock.method(rpc.Server.prototype, "getTransaction", async () => ({ latestLedger: 500 }));
  const send = t.mock.method(rpc.Server.prototype, "sendTransaction", async () => ({ status: "ERROR" }));
  const at: string[] = [];
  const pay = (save: () => Promise<void>) =>
    depositNote(sender, 1n, 1n, async (xdr) => (at.push("sign"), xdr), 1, save);
  const slow = () => new Promise<void>((r) => setTimeout(() => (at.push("saved"), r()), 5));
  await assert.rejects(pay(slow), /deposit failed/);
  assert.deepEqual([at, send.mock.callCount()], [["saved", "sign"], 1]);
  await assert.rejects(pay(async () => Promise.reject(new Error("not on disk"))), /not on disk/);
  assert.deepEqual([at.length, send.mock.callCount()], [2, 1]);
});

test("nothing is signed or submitted when either save to disk fails", async () => {
  for (const [from, deposits] of [[1, 0], [2, 1]]) {
    crash();
    [saves, failSavesFrom] = [0, from];
    const { deps, log } = setup();
    const res = await payOne(ADDR, alice, deps);
    assert.deepEqual([res.status, res.stop, res.error], ["failed", true, "not on disk"]);
    assert.deepEqual([log.deposits.length, log.signed, log.submitted], [deposits, 0, 0]);
    assert.equal(only().status, "failed");
  }
});

test("a payment stays paid when its outcome cannot be saved to disk", async () => {
  failSavesFrom = 3;
  const { deps, log } = setup();
  assert.equal((await payOne(ADDR, alice, deps)).status, "sent");
  assert.deepEqual([only().status, [...disk.values()][0].record.tx, log.submitted], ["sent", TX, 1]);
});

test("a payment lost from localStorage is restored before it can be paid or checked", async () => {
  void payOne(ADDR, alice, setup({ deposit: async (_c, _a, _s, _t, on) => (await on(TX), new Promise(() => {})) }).deps);
  await new Promise((r) => setTimeout(r, 20));
  const before = local();
  crash();
  assert.deepEqual(listRecords(ADDR, await store.load()), JSON.parse(before!), "listed without the lock");
  assert.equal(mem.size, 0);
  const { deps, log } = setup({ getTx: async () => ({ ...expired, status: "SUCCESS" }) });
  await locked(async (address) => {
    assert.equal(local(), before);
    assert.equal((await checkPayment(address, only().payload.secret, deps)).status, "sent");
  });
  assert.equal(log.deposits.length, 0);
});

test("a hash lost from localStorage is restored, so the payment is not taken for unsent", async () => {
  let flushed: string | undefined;
  await payOne(ADDR, alice, setup({
    deposit: async (c, a, signTx, t, on) => ((flushed = local()), unknown(c, a, signTx, t, on)),
  }).deps);
  crash(flushed);
  assert.equal(only().tx, undefined);
  await locked(async (address) => {
    assert.equal((await checkPayment(address, only().payload.secret, setup().deps)).status, "unconfirmed");
  });
  assert.deepEqual(only().tx, TX);
});

test("an older copy on disk does not undo a later change", async () => {
  await payOne(ADDR, alice, setup().deps);
  archiveSettled(ADDR); // Not written to disk.
  assert.equal(only().rev, [...disk.values()][0].record.rev! + 1);
  const before = local();
  await locked(async (_a, saved) => assert.equal(listRecords(ADDR, saved)[0].archived, true));
  assert.equal(local(), before);
  // Lost in a crash, the payment is listed as sent again, never as payable.
  crash();
  await locked();
  assert.deepEqual([only().status, !!only().archived], ["sent", false]);
});

test("a restored retry does not bring back the failed attempt it replaced", async () => {
  await payOne(ADDR, alice, setup({ signTx: async () => Promise.reject(new Error("declined")) }).deps);
  const flushed = local();
  await payOne(ADDR, alice, setup().deps);
  crash(flushed);
  await locked();
  assert.deepEqual(listRecords(ADDR).map((r) => [r.status, !!r.archived]), [["failed", true], ["sent", false]]);
});

test("payments of other wallets are found on disk, with their sender only there", async () => {
  await payOne("GOTHER", alice, setup().deps);
  crash();
  await locked(async (_a, saved) => {
    assert.deepEqual(listRecords(ADDR, saved), []);
    assert.deepEqual(listOtherRecords(ADDR, saved).map((r) => [r.sender, r.handle]), [["GOTHER", "github:alice"]]);
  });
  await runExclusive({ current: false }, fakeLocks(), store, async () => "GOTHER", async () => {});
  assert.equal("sender" in listRecords("GOTHER")[0], false);
});

test("nothing runs when either copy is unreadable, and neither is overwritten", async () => {
  await payOne(ADDR, alice, setup().deps);
  let ran = false;
  const run = async () => void (ran = true);
  await assert.rejects(locked(run, { load: async () => Promise.reject(new Error("blocked")) }), /blocked/);
  crash("{broken");
  await assert.rejects(locked(run), /could not be read/);
  assert.deepEqual([ran, local(), disk.size], [false, "{broken", 1]);
});
