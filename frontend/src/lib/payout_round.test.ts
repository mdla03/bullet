import { test } from "node:test";
import assert from "node:assert/strict";
import { TOKENS } from "./amount";
import {
  checkHandles,
  classify,
  parseRound,
  sendRound,
  summarize,
  type HandleCheck,
  type ResolverReply,
  type RoundPayment,
} from "./payout_round";

const XLM = TOKENS[1];
const registered: ResolverReply = { status: 200, body: { found: true, stellarAddress: "G" } };
const candidate = (handle: string) => ({ type: "github", label: "GitHub", handle });
const noSleep = async () => {};

test("parseRound skips the header and blank lines and keeps line numbers", () => {
  const rows = parseRound('handle,amount\r\n\ngithub:a, 1.5\r\n"b@x.co";2\nx:c\t3', XLM);
  assert.deepEqual(
    rows.map((r) => [r.line, r.handle, r.stroops]),
    [[3, "github:a", 15_000_000n], [4, "b@x.co", 20_000_000n], [5, "x:c", 30_000_000n]]
  );
});

test("parseRound rejects bad lines instead of guessing an amount", () => {
  // "1,000" must not be read as 1.
  const rows = parseRound("a,1,000\nb,0\nc,-4\nd,\n,5\ne,1.00000001", XLM);
  assert.equal(rows.length, 6);
  for (const r of rows) {
    assert.ok(r.error, `line ${r.line} has an error`);
    assert.equal(r.stroops, undefined, `line ${r.line} has no amount`);
  }
});

test("parseRound says when a comma inside the amount is the problem", () => {
  const [thousands, extra] = parseRound("a,1,000\nb,1,memo", XLM);
  assert.match(thousands.error!, /without commas/);
  assert.match(extra.error!, /one handle and one amount/);
});

test("classify offers an invite only for a 404 with one candidate", () => {
  const one = { found: false, candidates: [candidate("github:a")] };
  const two = { found: false, candidates: [candidate("github:a"), candidate("x:a")] };
  assert.equal(classify(registered).status, "registered");
  assert.equal(classify({ status: 404, body: one }).status, "invite");
  assert.equal(classify({ status: 404, body: two }).status, "invalid");
  assert.match((classify({ status: 404, body: two }) as { reason: string }).reason, /github:a or x:a/);
  assert.equal(classify({ status: 404, body: { found: false, candidates: [] } }).status, "invalid");
  assert.equal(classify({ status: 300, body: two }).status, "invalid");
  assert.equal(classify({ status: 500, body: one }).status, "unchecked");
  assert.equal(classify({ status: 429, body: {} }).status, "unchecked");
});

test("checkHandles looks up each handle once and waits out the rate limit", async () => {
  const rows = parseRound("github:a,1\nGitHub:A,2\ngithub:b,3\nbad,zero", XLM);
  const calls: string[] = [];
  let slept = 0;
  const replies: ResolverReply[] = [{ status: 429, body: {} }, registered, registered];
  const checks = await checkHandles(rows, new Map(), {
    resolve: async (h) => (calls.push(h), replies.shift()!),
    sleep: async () => void slept++,
  });
  assert.deepEqual(calls, ["GitHub:A", "GitHub:A", "github:b"]);
  assert.equal(slept, 1);
  assert.equal(checks.get("github:a")?.status, "registered");
  assert.equal(checks.get("github:b")?.status, "registered");
});

test("checkHandles caches answers but retries a handle it could not check", async () => {
  const rows = parseRound("ok,1\ndown,1", XLM);
  const cache = new Map<string, HandleCheck>();
  const calls: string[] = [];
  const resolve = async (h: string) => {
    calls.push(h);
    if (h === "down") throw new Error("offline");
    return registered;
  };
  const first = await checkHandles(rows, cache, { resolve, sleep: noSleep });
  assert.equal(first.get("down")?.status, "unchecked");
  await checkHandles(rows, cache, { resolve, sleep: noSleep });
  assert.deepEqual(calls, ["ok", "down", "down"]);
});

test("sendRound sends payable rows sequentially and reports progress", async () => {
  const rows = parseRound("a,1\nb,2\nbad,nope", XLM);
  const checks = new Map<string, HandleCheck>([
    ["a", { status: "registered" }],
    ["b", { status: "invite" }],
    // "bad" has no check entry (error row: no stroops)
  ]);
  const order: string[] = [];
  const progressSnapshots: string[][] = [];
  const result = await sendRound(rows, checks, {
    sendOne: async (row) => {
      order.push(row.handle);
      return { txHash: `hash-${row.handle}` };
    },
    onProgress: (p) => progressSnapshots.push(p.map((x) => x.status)),
  });
  // Only a and b are payable; bad has no stroops so it is excluded.
  assert.deepEqual(order, ["a", "b"]);
  assert.equal(result.length, 2);
  assert.equal(result[0].status, "sent");
  assert.equal(result[0].txHash, "hash-a");
  assert.equal(result[1].status, "sent");
  assert.equal(result[1].txHash, "hash-b");
  // Progress: for each row we get a "sending" snapshot then a "sent" snapshot.
  assert.deepEqual(progressSnapshots[0], ["sending", "pending"]);
  assert.deepEqual(progressSnapshots[1], ["sent", "pending"]);
  assert.deepEqual(progressSnapshots[2], ["sent", "sending"]);
  assert.deepEqual(progressSnapshots[3], ["sent", "sent"]);
});

test("sendRound marks a row failed when sendOne throws and continues", async () => {
  const rows = parseRound("a,1\nb,2", XLM);
  const checks = new Map<string, HandleCheck>([
    ["a", { status: "registered" }],
    ["b", { status: "registered" }],
  ]);
  const result = await sendRound(rows, checks, {
    sendOne: async (row) => {
      if (row.handle === "a") throw new Error("network error");
      return { txHash: "hash-b" };
    },
    onProgress: () => {},
  });
  assert.equal(result[0].status, "failed");
  assert.ok(result[0].error?.includes("network error"));
  assert.equal(result[1].status, "sent");
  assert.equal(result[1].txHash, "hash-b");
});

test("sendRound skips rows blocked by parse errors or bad checks", async () => {
  // "nope" has no stroops; "c" has unchecked status.
  const rows = parseRound("a,1\nnope,bad\nc,3", XLM);
  const checks = new Map<string, HandleCheck>([
    ["a", { status: "registered" }],
    ["c", { status: "unchecked", reason: "offline" }],
  ]);
  const called: string[] = [];
  const result = await sendRound(rows, checks, {
    sendOne: async (row) => { called.push(row.handle); return { txHash: "h" }; },
    onProgress: () => {},
  });
  assert.deepEqual(called, ["a"]);
  assert.equal(result.length, 1);
});

test("sendRound failing guard: failure is detected when sendOne always succeeds", async () => {
  // This test verifies the failure path is reachable.
  // Break the guard: if sendOne never throws, failed status never appears.
  const rows = parseRound("a,1", XLM);
  const checks = new Map<string, HandleCheck>([["a", { status: "registered" }]]);
  const result = await sendRound(rows, checks, {
    sendOne: async () => { throw new Error("forced"); },
    onProgress: () => {},
  });
  assert.equal(result[0].status, "failed");
  // Confirm: if no throw, status is "sent", not "failed".
  const result2 = await sendRound(rows, checks, {
    sendOne: async () => ({ txHash: "ok" }),
    onProgress: () => {},
  });
  assert.equal(result2[0].status, "sent");
});

test("summarize totals only the payable lines", () => {
  const rows = parseRound("a,1\nb,2\nc,4\nd,8\ne,nope", XLM);
  const checks = new Map<string, HandleCheck>([
    ["a", { status: "registered" }],
    ["b", { status: "invite" }],
    ["c", { status: "invalid", reason: "" }],
    ["d", { status: "unchecked", reason: "" }],
    ["e", { status: "registered" }],
  ]);
  assert.deepEqual(summarize(rows, checks), {
    payable: 2,
    blocked: 3,
    invites: 1,
    totalStroops: 30_000_000n,
  });
});
