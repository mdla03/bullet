// Deposit indexer: leaf placement, event paging and the root-post guard.
//
// The tree must hold each leaf at the contract's own leafIndex. Renumbering by
// array position, skipping ledgers the RPC never returned, or posting a root
// over a tree that disagrees with the contract all strand real notes.
//
// Run: node --import tsx/esm --experimental-test-module-mocks --test src/indexer.test.ts
import { describe, it, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import * as real from "@stellar/stellar-sdk";

const TMP = path.join(os.tmpdir(), `zk_indexer_test_${Date.now()}.json`);
process.env.LEAVES_FILE_OVERRIDE = TMP;
fs.rmSync(TMP, { force: true });
process.env.INDEXER_MAX_PAGES = "3";
process.env.INDEXER_LOST_LEAVES = "7";

const CONTRACT = "CCHHGCD33G5STIXEQGYK3IW3FOVJ7YTY4QKDWPMVHBRGIXDIV5OQQYSW";
const { xdr } = real;

// ── fake Postgres (merkle_store) ──────────────────────────────────────────────
let rows = new Map<number, string>();
let cursor: number | null = null;
const cursorWrites: number[] = [];
mock.module("./merkle_store.js", {
  namedExports: {
    loadLeaves: async () =>
      [...rows.entries()].map(([leafIndex, commitment]) => ({ leafIndex, commitment })),
    appendLeaf: async (i: number, c: string) => void rows.set(i, c),
    appendLeaves: async (entries: { leafIndex: number; commitment: string }[]) =>
      void entries.forEach((e) => rows.set(e.leafIndex, e.commitment)),
    getCursor: async () => cursor,
    setCursor: async (l: number) => {
      cursor = l;
      cursorWrites.push(l);
    },
    clearAll: async () => {
      rows = new Map();
      cursor = null;
    },
  },
});

mock.module("./chain_config.js", {
  namedExports: {
    RPC_URL: "http://fake-rpc",
    CONTRACT_ID: CONTRACT,
    ADMIN_KEY: real.Keypair.random().secret(),
  },
});

// ── fake Soroban RPC ──────────────────────────────────────────────────────────
type Page = { events: unknown[]; cursorLedger: number; latestLedger: number };
let pages: Page[] = [];
let chainIndex = 0;
let latest = 300;
const knownRoots = new Set<string>();
let posts = 0;

// Ledger-accurate chain for tests that poll repeatedly; replaces `pages` when set.
// `hidden` events are left out of a response that still claims to cover them.
type ChainEvent = ReturnType<typeof depositEvent> & { hidden?: boolean };
let chain: { oldest: number; events: ChainEvent[] } | null = null;
let calls: string[] = [];
let scanStarts: number[] = [];

function chainPage(req: { startLedger?: number; cursor?: string; limit: number }) {
  const { oldest, events } = chain!;
  // An event's id is its ledger plus its position, so cursors can point mid-ledger.
  const idOf = (i: number) => (BigInt(events[i].ledger) << 32n) + BigInt(i);
  const after = req.cursor ? BigInt(req.cursor.split("-")[0]) : (BigInt(req.startLedger!) << 32n) - 1n;
  const from = req.startLedger ?? Number(after >> 32n);
  if (from < oldest || from > latest) throw new Error("startLedger must be within the ledger range");
  if (req.startLedger !== undefined) scanStarts.push(from);
  const end = Math.min(from + 9999, latest);
  const hits = events
    .map((e, i) => i)
    .filter((i) => !events[i].hidden && idOf(i) > after && events[i].ledger <= end)
    .slice(0, req.limit);
  const last = hits.length === req.limit ? idOf(hits[hits.length - 1]) : (BigInt(end + 1) << 32n) - 1n;
  return { events: hits.map((i) => events[i]), cursor: `${last}-0`, latestLedger: latest, oldestLedger: oldest };
}

const cursorFor = (ledger: number) => `${(BigInt(ledger) << 32n) + 4095n}-4294967295`;
function page(p: Page) {
  return { events: p.events, cursor: cursorFor(p.cursorLedger), latestLedger: p.latestLedger, oldestLedger: 1 };
}
function depositEvent(ledger: number, index: number, fill: number) {
  return {
    ledger,
    topic: [xdr.ScVal.scvSymbol("deposit")],
    value: xdr.ScVal.scvVec([
      xdr.ScVal.scvBytes(Buffer.alloc(32, fill)),
      xdr.ScVal.scvU64(new xdr.Uint64(BigInt(index))),
    ]),
  };
}
const decOf = (fill: number) => BigInt("0x" + Buffer.alloc(32, fill).toString("hex")).toString();

class FakeServer {
  async getLatestLedger() {
    calls.push("getLatestLedger");
    return { sequence: latest };
  }
  async getEvents(req: { startLedger?: number; cursor?: string; limit: number }) {
    calls.push("getEvents");
    if (chain) return chainPage(req);
    if (req.startLedger !== undefined) return page(pages[0]);
    const i = pages.findIndex((p) => cursorFor(p.cursorLedger) === req.cursor);
    return page(pages[i + 1]);
  }
  async getContractData(_c: string, key: InstanceType<typeof xdr.ScVal>) {
    calls.push("getContractData");
    // Only the contract instance (for `Index`) is read this way now;
    // is_known_root goes through simulateTransaction below, matching how the
    // real is_known_root view is called.
    if (key.switch().name === "scvLedgerKeyContractInstance") {
      const storage = [{ key: () => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Index")]), val: () => xdr.ScVal.scvU64(new xdr.Uint64(BigInt(chainIndex))) }];
      return { val: { contractData: () => ({ val: () => ({ instance: () => ({ storage: () => storage }) }) }) } };
    }
    throw new Error("not found");
  }
  async getAccount(pub: string) {
    calls.push("getAccount");
    return new real.Account(pub, "1");
  }
  async prepareTransaction(tx: unknown) {
    return tx;
  }
  async simulateTransaction(tx: { operations: { func: InstanceType<typeof xdr.HostFunction> }[] }) {
    calls.push("simulateTransaction");
    // Only is_known_root is simulated by indexer.ts; read the root bytes arg
    // straight off the built operation, same as a real RPC would decode it.
    const invoke = tx.operations[0].func.invokeContract();
    const rootHex = Buffer.from(invoke.args()[0].bytes()).toString("hex");
    return { result: { retval: xdr.ScVal.scvBool(knownRoots.has(rootHex)) } };
  }
  async sendTransaction() {
    posts += 1;
    if (chain) markRootKnown();
    return { status: "PENDING", hash: "h" };
  }
  async pollTransaction() {
    return { status: "SUCCESS" };
  }
}

const { default: _d, ...sdkExports } = real as Record<string, unknown>;
mock.module("@stellar/stellar-sdk", {
  namedExports: { ...sdkExports, rpc: { ...real.rpc, Server: FakeServer } },
});

const leaves = await import("./leaves.js");
const tree = await import("./tree.js");
const indexer = await import("./indexer.js");

beforeEach(async () => {
  rows = new Map();
  cursor = null;
  cursorWrites.length = 0;
  pages = [];
  chainIndex = 0;
  latest = 300;
  knownRoots.clear();
  posts = 0;
  chain = null;
  calls = [];
  scanStarts = [];
  leaves._resetForTests();
  await indexer.hydrate();
});

describe("hydrate", () => {
  it("puts each stored leaf at its leaf_index, keeping gaps and ignoring row order", async () => {
    rows = new Map([
      [5, decOf(5)],
      [2, decOf(2)],
    ]);
    await indexer.hydrate();
    assert.equal(leaves.at(5), decOf(5));
    assert.equal(leaves.at(2), decOf(2));
    assert.deepEqual(leaves.missing(), [0, 1, 3, 4]);
    // Leaf 5 is a right child; its sibling at 4 is empty.
    assert.equal(tree.pathFor(5).pathIndices[0], 1);
    assert.equal(tree.pathFor(5).pathElements[0], "0");
  });
});

describe("pollOnce paging", () => {
  it("follows the RPC cursor across empty windows and never skips unscanned ledgers", async () => {
    cursor = 9; // start at ledger 10
    chainIndex = 1;
    pages = [
      { events: [], cursorLedger: 110, latestLedger: latest },
      { events: [], cursorLedger: 210, latestLedger: latest },
      { events: [depositEvent(250, 0, 7)], cursorLedger: 301, latestLedger: latest },
    ];
    const { inserted } = await indexer.pollOnce();
    assert.equal(inserted, 1);
    assert.equal(rows.get(0), decOf(7));
    assert.deepEqual(cursorWrites, [109, 209, 288]);
    assert.equal(posts, 1);
  });
});

describe("root post guard", () => {
  it("posts nothing when a leaf index is missing", async () => {
    cursor = 9;
    chainIndex = 3;
    pages = [{ events: [depositEvent(20, 0, 1), depositEvent(21, 2, 3)], cursorLedger: 301, latestLedger: latest }];
    await indexer.pollOnce();
    assert.equal(leaves.count(), 3);
    assert.equal(posts, 0);
  });

  it("posts nothing when the leaf count disagrees with the contract Index", async () => {
    cursor = 9;
    chainIndex = 3;
    pages = [{ events: [depositEvent(20, 0, 1), depositEvent(21, 1, 2)], cursorLedger: 301, latestLedger: latest }];
    await indexer.pollOnce();
    assert.equal(posts, 0);
  });

  it("posts once when the tree matches, and not again once the root is known", async () => {
    cursor = 9;
    chainIndex = 2;
    pages = [{ events: [depositEvent(20, 0, 1), depositEvent(21, 1, 2)], cursorLedger: 301, latestLedger: latest }];
    await indexer.pollOnce();
    assert.equal(posts, 1);
    knownRoots.add(BigInt(tree.root()).toString(16).padStart(64, "0"));
    cursor = 9;
    await indexer.hydrate();
    await indexer.pollOnce();
    assert.equal(posts, 1);
  });
});

/** Poll `n` times, moving the chain tip forward `step` ledgers before each. */
async function pollTimes(n: number, step = 1): Promise<void> {
  for (let i = 0; i < n; i++) {
    latest += step;
    await indexer.pollOnce();
  }
}
const markRootKnown = () => knownRoots.add(BigInt(tree.root()).toString(16).padStart(64, "0"));

describe("overlap at the chain tip", () => {
  it("picks up a deposit the RPC left out of a ledger it claimed to cover", async () => {
    latest = 1000;
    cursor = 990;
    chainIndex = 2;
    const late: ChainEvent = { ...depositEvent(1000, 0, 1), hidden: true };
    chain = { oldest: 1, events: [late, depositEvent(1002, 1, 2)] };
    await indexer.pollOnce();
    await pollTimes(3); // leaf 1 is indexed, leaf 0 was missed
    assert.equal(leaves.at(1), decOf(2));
    assert.equal(leaves.at(0), undefined);
    assert.equal(posts, 0);
    late.hidden = false;
    await pollTimes(1);
    assert.equal(rows.get(0), decOf(1));
    assert.equal(posts, 1);
    assert.ok(scanStarts.every((l) => l > 980), "found by the overlap, not by a rescan");
  });

  it("makes the same RPC calls as before in steady state: one of each per poll", async () => {
    latest = 1000;
    cursor = 900;
    chainIndex = 1;
    chain = { oldest: 1, events: [depositEvent(950, 0, 1)] };
    await indexer.pollOnce();
    markRootKnown();
    calls = [];
    await pollTimes(50);
    const perPoll = ["getLatestLedger", "getEvents", "getContractData", "getAccount", "simulateTransaction"];
    assert.deepEqual(calls, Array.from({ length: 50 }, () => perPoll).flat());
  });

  it("gets through more events at the tip than one poll may page", async () => {
    latest = 110;
    cursor = 99;
    chainIndex = 650; // MAX_PAGES (3) * 200 is 600
    const fill = (i: number) => {
      const e = depositEvent(100 + Math.floor(i / 65), i, 1);
      const bytes = Buffer.alloc(32);
      bytes.writeUInt32BE(i + 1, 28);
      e.value = xdr.ScVal.scvVec([xdr.ScVal.scvBytes(bytes), xdr.ScVal.scvU64(new xdr.Uint64(BigInt(i)))]);
      return e;
    };
    chain = { oldest: 1, events: Array.from({ length: 650 }, (_, i) => fill(i)) };
    await indexer.pollOnce();
    assert.equal(leaves.count(), 600);
    await pollTimes(12);
    assert.equal(leaves.count(), 650);
    assert.equal(posts, 1);
  });
});

describe("self-heal", () => {
  it("rescans for a hole behind the overlap, only once it has outlived the overlap", async () => {
    latest = 60_000;
    cursor = 59_988;
    chainIndex = 3;
    rows = new Map([[0, decOf(1)], [2, decOf(3)]]);
    await indexer.hydrate();
    chain = { oldest: 1, events: [depositEvent(59_500, 1, 2)] };
    await indexer.pollOnce();
    await pollTimes(12);
    assert.ok(scanStarts.every((l) => l > 59_980), "no rescan while the overlap could still fill it");
    assert.equal(posts, 0);
    await pollTimes(1);
    assert.equal(rows.get(1), decOf(2));
    assert.equal(posts, 1);
  });

  it("rescans when the newest leaves are missing, widening until it finds them", async () => {
    latest = 60_000;
    cursor = 59_988;
    chainIndex = 2;
    rows = new Map([[0, decOf(1)]]);
    await indexer.hydrate();
    chain = { oldest: 1, events: [depositEvent(20_000, 1, 2)] };
    await indexer.pollOnce();
    await pollTimes(45);
    assert.equal(rows.get(1), decOf(2));
    assert.equal(posts, 1);
    assert.deepEqual(scanStarts.filter((l) => l < 59_980), [59_012, 50_024, 1, 29_998]);
  });

  it("never posts over an unfillable hole and does not hammer the RPC", async () => {
    latest = 60_000;
    cursor = 59_988;
    chainIndex = 3;
    rows = new Map([[0, decOf(1)], [2, decOf(3)]]);
    await indexer.hydrate();
    chain = { oldest: 30_000, events: [] };
    await indexer.pollOnce();
    calls = [];
    await pollTimes(2000);
    assert.equal(posts, 0);
    assert.equal(leaves.at(1), undefined);
    const rescans = scanStarts.filter((l, i) => i > 0 && l < scanStarts[i - 1]);
    assert.ok(Math.min(...scanStarts) >= 30_000);
    // 1k, 10k, then the full retained range now and every 720 ledgers.
    assert.equal(rescans.length, 5);
    const extra = calls.filter((c) => c === "getEvents").length - 2000;
    assert.ok(extra > 0 && extra <= 15, `${extra} extra getEvents calls`);
  });

  it("does not rescan for a new deposit the events have not shown yet", async () => {
    latest = 60_000;
    cursor = 59_988;
    chain = { oldest: 1, events: [] };
    for (let i = 0; i < 6; i++) {
      // Index is ahead of the events for 5 polls, then the event shows up.
      const e: ChainEvent = { ...depositEvent(latest + 1, i, i + 1), hidden: true };
      chain.events.push(e);
      chainIndex = i + 1;
      await pollTimes(5);
      e.hidden = false;
      await pollTimes(1);
    }
    assert.equal(leaves.count(), 6);
    assert.equal(posts, 6);
    assert.ok(scanStarts.every((l, i) => i === 0 || l >= scanStarts[i - 1]), "cursor never rewound");
  });

  it("does not rescan for, or block on, an accepted lost leaf", async () => {
    latest = 60_000;
    cursor = 59_988;
    chainIndex = 9;
    rows = new Map([0, 1, 2, 3, 4, 5, 6, 8].map((i) => [i, decOf(i + 1)]));
    await indexer.hydrate();
    markRootKnown();
    chain = { oldest: 1, events: [] };
    await pollTimes(100);
    assert.ok(scanStarts.every((l) => l > 59_980));
  });

  it("does not jump a long backfill forward because of leaves it has not reached", async () => {
    latest = 75_000;
    cursor = 0;
    chainIndex = 3;
    chain = { oldest: 1, events: [depositEvent(5, 0, 1), depositEvent(65_000, 1, 2), depositEvent(74_900, 2, 3)] };
    await indexer.pollOnce(); // 3 pages of 10k ledgers per poll
    assert.equal(leaves.count(), 1);
    await pollTimes(2, 20);
    assert.equal(leaves.count(), 3);
    assert.deepEqual(leaves.missing(), []);
    assert.equal(posts, 1);
    assert.ok(scanStarts.every((l, i) => i === 0 || l >= scanStarts[i - 1]));
  });
});
