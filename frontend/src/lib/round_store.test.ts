import { test, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { PaymentRecord } from "./round_payment";
import { roundStore } from "./round_store";

type Handler = (() => void) | null | undefined;
type Tx = { oncomplete?: Handler; onabort?: Handler; mode: string; options: unknown };

/** Just enough IndexedDB: requests succeed at once, and the test decides when
 *  the transaction completes or aborts. */
const rows = new Map<string, unknown>();
let txs: Tx[] = [];
const soon = <T>(result: T) => {
  const request: { result: T; onsuccess?: Handler } = { result };
  queueMicrotask(() => request.onsuccess?.());
  return request;
};
const objectStore = () => ({
  getAll: () => soon([...rows.values()]),
  get: (id: string) => soon(rows.get(id)),
  put: (value: unknown, id: string) => rows.set(id, value),
});
const db = {
  close: () => {},
  transaction: (_name: string, mode: string, options: unknown) => {
    const tx: Tx = { mode, options };
    txs.push(tx);
    return Object.assign(tx, { objectStore });
  },
};
const install = (open: () => unknown) =>
  ((globalThis as unknown as { indexedDB: unknown }).indexedDB = { open });

const tick = () => new Promise((r) => setImmediate(r));
const state = async (p: Promise<unknown>) => {
  let s = "pending";
  p.then(() => (s = "done"), () => (s = "failed"));
  await tick();
  return s;
};
const record = (rev: number, status = "sending") => ({ payload: { secret: "s1" }, status, rev }) as PaymentRecord;

beforeEach(() => {
  rows.clear();
  txs = [];
  install(() => soon(db));
});
afterEach(() => mock.timers.reset());

test("a save is strict and only done once the transaction completes", async () => {
  const saving = roundStore.save("GA", [record(1)]);
  assert.equal(await state(saving), "pending");
  assert.equal(rows.size, 1, "the request itself already succeeded");
  assert.deepEqual([txs[0].mode, txs[0].options], ["readwrite", { durability: "strict" }]);
  txs[0].oncomplete!();
  await saving;
  const loading = roundStore.load();
  await tick();
  txs[1].oncomplete!();
  assert.deepEqual(await loading, [{ sender: "GA", record: record(1) }]);
});

test("a save never replaces a newer revision", async () => {
  for (const r of [record(3, "sent"), record(2)]) {
    const saving = roundStore.save("GA", [r]);
    await tick();
    txs.at(-1)!.oncomplete!();
    await saving;
  }
  assert.deepEqual(rows.get("s1"), { sender: "GA", record: record(3, "sent") });
});

test("an aborted transaction, as on a full disk, fails the save", async () => {
  const saving = roundStore.save("GA", [record(1)]);
  await tick();
  txs[0].onabort!();
  await assert.rejects(saving, /could not save the payment to disk/);
});

test("a database that refuses or never answers fails with a plain message", async () => {
  install(() => {
    throw new Error("SecurityError");
  });
  await assert.rejects(roundStore.load(), /could not be read. Nothing was sent/);
  mock.timers.enable({ apis: ["setTimeout"] });
  install(() => ({}));
  const saving = roundStore.save("GA", [record(1)]);
  mock.timers.tick(9_999);
  assert.equal(await state(saving), "pending");
  mock.timers.tick(1);
  await assert.rejects(saving, /could not save the payment to disk/);
});
