import { test } from "node:test";
import assert from "node:assert/strict";
import { TOKENS } from "./amount";
import {
  checkHandles,
  classify,
  parseRound,
  planRound,
  remainingConsent,
  roundCsv,
  sendRound,
  summarize,
  type HandleCheck,
  type ResolverReply,
  type RoundPayment,
} from "./payout_round";
import type { PayResult, PriorPayment } from "./round_payment";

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
  assert.equal(classify("a", registered).status, "registered");
  assert.equal(classify("a", { status: 404, body: one }).status, "invite");
  assert.equal(classify("a", { status: 404, body: two }).status, "invalid");
  assert.match((classify("a", { status: 404, body: two }) as { reason: string }).reason, /github:a or x:a/);
  assert.equal(classify("a", { status: 404, body: { found: false, candidates: [] } }).status, "invalid");
  assert.equal(classify("a", { status: 300, body: two }).status, "invalid");
  assert.equal(classify("a", { status: 500, body: one }).status, "unchecked");
  assert.equal(classify("a", { status: 429, body: {} }).status, "unchecked");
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

const reg = (handle: string, address = `G-${handle}`): HandleCheck => ({ status: "registered", handle, address });
const inv = (handle: string): HandleCheck => ({ status: "invite", handle });

test("classify returns the canonical handle, not the typed text", () => {
  const typed = classify(" @Some-Dev", { status: 404, body: { found: false, candidates: [candidate("github:some-dev")] } });
  assert.deepEqual(typed, { status: "invite", handle: "github:some-dev" });
  const found = classify("Alice", {
    status: 200,
    body: { found: true, stellarAddress: "GA", zeekPayPubKey: "k", type: "x" },
  });
  assert.deepEqual(found, { status: "registered", handle: "@alice", address: "GA", pubKeyHex: "k" });
});

const saved = (over: Partial<PriorPayment>): PriorPayment => ({
  payload: { secret: "aa", recipientDigest: "1", amount: 10_000_000, tokenId: 1 },
  handle: "@a",
  line: 1,
  delivery: { kind: "none" },
  status: "sent",
  createdAt: "",
  ...over,
});

test("a re-checked list leaves out everyone with a payment that may hold money", () => {
  const rows = parseRound("a,1\nb,2\nc,3\nd,4\ne,5\nf,6", XLM);
  const checks = new Map(["a", "b", "c", "d", "e", "f"].map((h) => [h, reg(`@${h}`)]));
  const records = [
    saved({ handle: "@a", status: "sent" }),
    saved({ handle: "@b", status: "undelivered" }),
    saved({ handle: "@c", status: "unconfirmed" }),
    saved({ handle: "@d", status: "sending" }),
    saved({ handle: "@e", status: "failed" }),
    saved({ handle: "@f", status: "sent", archived: true }),
  ];
  const plan = planRound(rows, checks, records, new Set());
  assert.deepEqual(plan.map((p) => p.payable), [false, false, false, false, true, true]);
  assert.match(plan[0].note!, /Already paid 1 XLM/);
  assert.match(plan[2].note!, /not confirmed yet/);
  // Paying again is a choice, but never while an outcome is undecided.
  const all = planRound(rows, checks, records, new Set([1, 2, 3, 4]));
  assert.deepEqual(all.map((p) => p.payable), [true, true, false, false, true, true]);
});

test("a paid person is matched by account when listed under another handle", () => {
  const rows = parseRound("a@x.co,1", XLM);
  const checks = new Map([["a@x.co", reg("a@x.co", "G1")]]);
  const plan = planRound(rows, checks, [saved({ handle: "github:a", address: "G1" })], new Set());
  assert.equal(plan[0].payable, false);
});

test("people paid from another wallet are left out, and an undecided payment there blocks", () => {
  const rows = parseRound("a,1\nb,2\nc,3", XLM);
  const checks = new Map(["a", "b", "c"].map((h) => [h, reg(`@${h}`)]));
  const records = [
    saved({ handle: "@a", sender: "GOTHERWALLET" }),
    saved({ handle: "@b", sender: "GOTHERWALLET", status: "unconfirmed" }),
    saved({ handle: "@c", sender: "GOTHERWALLET", status: "failed" }),
  ];
  const plan = planRound(rows, checks, records, new Set([2]));
  assert.deepEqual(plan.map((p) => p.payable), [false, false, true]);
  assert.equal(plan[0].note, "Already paid from another wallet.");
  assert.match(plan[1].note!, /GOTH\.\.\.LLET.*Connect that wallet/);
  assert.equal(planRound(rows, checks, records, new Set([1]))[0].payable, true);
});

test("an undeterminable payment can be paid again only by choice, with a warning", () => {
  const rows = parseRound("a,1", XLM);
  const checks = new Map([["a", reg("@a")]]);
  const records = [saved({ handle: "@a", status: "undetermined" })];
  const [p] = planRound(rows, checks, records, new Set());
  assert.deepEqual([p.payable, p.canInclude], [false, true]);
  assert.match(p.note!, /may be paid twice/);
  assert.equal(planRound(rows, checks, records, new Set([1]))[0].payable, true);
});

test("one Pay again covers one payment", async () => {
  // Alice twice, line 2 chosen. Line 1 is declined, line 2 is paid.
  const rows = parseRound("a,1\na,2", XLM);
  const checks = new Map([["a", reg("@a")]]);
  let included: ReadonlySet<number> = new Set([2]);
  const start = rows.map((row): RoundPayment => ({ row, check: checks.get("a") as RoundPayment["check"], status: "pending" }));
  const results: PayResult[] = [
    { status: "failed", record: saved({ status: "failed" }) },
    { status: "sent", record: saved({ line: 2 }) },
  ];
  await sendRound(start, [0, 1], {
    pay: async () => results.shift()!,
    onProgress: (p) => (included = remainingConsent(included, p)),
  });
  const again = planRound(rows, checks, [saved({ line: 2 })], included);
  assert.deepEqual(again.map((p) => p.payable), [false, false]);
  // A payment that failed did not use the choice up.
  assert.deepEqual([...remainingConsent(new Set([1]), [{ ...start[0], status: "failed", record: saved({}) }])], [1]);
});

test("duplicate recipients are flagged across case and aliases", () => {
  const rows = parseRound("some-dev,1\nGitHub:Some-Dev,2\nb,3\nb@x.co,4\nc,5", XLM);
  const checks = new Map([
    ["some-dev", inv("github:some-dev")],
    ["github:some-dev", inv("github:some-dev")],
    ["b", reg("@b", "G1")],
    ["b@x.co", reg("b@x.co", "G1")],
    ["c", reg("@c")],
  ]);
  const plan = planRound(rows, checks, [], new Set());
  assert.deepEqual(plan.map((p) => p.note), [undefined, "Same person as line 1.", undefined, "Same person as line 3.", undefined]);
  assert.deepEqual(plan.map((p) => p.payable), [true, false, true, false, true]);
  assert.equal(planRound(rows, checks, [], new Set([2]))[1].payable, true);
});

test("summarize totals only the lines that would be sent", () => {
  const rows = parseRound("a,1\nb,2\nc,4\nd,8\ne,nope\na,16", XLM);
  const checks = new Map<string, HandleCheck>([
    ["a", reg("@a")],
    ["b", inv("@b")],
    ["c", { status: "invalid", reason: "x" }],
    ["d", { status: "unchecked", reason: "x" }],
  ]);
  assert.deepEqual(summarize(planRound(rows, checks, [], new Set())), {
    payable: 2,
    blocked: 3,
    left: 1,
    invites: 1,
    totalStroops: 30_000_000n,
  });
});

const list = (n: number): RoundPayment[] =>
  parseRound(Array.from({ length: n }, (_, i) => `h${i},${i + 1}`).join("\n"), XLM).map((row) => ({
    row,
    check: reg(row.handle) as RoundPayment["check"],
    status: "pending",
  }));
const run = async (start: RoundPayment[], results: PayResult[], shouldStop?: () => boolean) => {
  const paid: string[] = [];
  const seen: string[][] = [];
  const end = await sendRound(start, start.map((_, i) => i), {
    pay: async (row) => (paid.push(row.handle), results.shift() ?? { status: "sent" }),
    onProgress: (p) => seen.push(p.map((x) => x.status)),
    shouldStop,
  });
  return { paid, seen, statuses: end.map((p) => p.status) };
};

test("sendRound pays one at a time and carries on after an ordinary failure", async () => {
  const { paid, seen, statuses } = await run(list(2), [{ status: "failed", error: "x" }, { status: "sent" }]);
  assert.deepEqual(paid, ["h0", "h1"]);
  assert.deepEqual(statuses, ["failed", "sent"]);
  assert.deepEqual(seen[0], ["sending", "pending"]);
  assert.deepEqual(seen[2], ["failed", "sending"]);
});

test("a result that asks to stop leaves later rows pending", async () => {
  const { paid, statuses } = await run(list(3), [{ status: "sent" }, { status: "failed", stop: true }, { status: "sent" }]);
  assert.deepEqual(paid, ["h0", "h1"]);
  assert.deepEqual(statuses, ["sent", "failed", "pending"]);
});

test("stopping lets the current payment settle and starts no other", async () => {
  let stop = false;
  const start = list(2);
  const end = await sendRound(start, [0, 1], {
    pay: async () => ((stop = true), { status: "sent" }),
    onProgress: () => {},
    shouldStop: () => stop,
  });
  assert.deepEqual(end.map((p) => p.status), ["sent", "pending"]);
});

test("only pending and failed rows are ever paid", async () => {
  const states = ["pending", "failed", "sending", "sent", "undelivered", "unconfirmed"] as const;
  const start = list(6).map((p, i) => ({ ...p, status: states[i] }));
  const { paid } = await run(start, [{ status: "sent" }, { status: "sent" }]);
  assert.deepEqual(paid, ["h0", "h1"]);
});

test("the CSV quotes cells and defuses formulas", () => {
  const base = { line: 1, amount: "1", token: "USDC", status: "sent" };
  const csv = roundCsv([
    { ...base, handle: "@alice", txHash: "abc", claimLink: "https://b/c?p=1" },
    { ...base, line: 2, handle: '=HYPERLINK("x"),y', status: "blocked", error: "a\nb" },
    ...["+1", "-1", "\tx", "\rx"].map((handle) => ({ ...base, handle })),
  ]);
  const lines = csv.split("\r\n");
  assert.equal(lines[0], '"line","handle","amount","token","status","tx_hash","error","claim_link"');
  assert.equal(lines[1], '"1","\'@alice","1","USDC","sent","abc","","https://b/c?p=1"');
  assert.equal(lines[2], '"2","\'=HYPERLINK(""x""),y","1","USDC","blocked","","a\nb",""');
  for (const [i, h] of ["+1", "-1", "\tx", "\rx"].entries()) assert.ok(lines[3 + i].startsWith(`"1","'${h}"`), h);
});
