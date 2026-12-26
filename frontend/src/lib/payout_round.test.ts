import { test } from "node:test";
import assert from "node:assert/strict";
import type { HandleTypeId } from "@zeekpay/shared";
import { TOKENS } from "./amount";
import {
  checkHandles,
  classify,
  handleKey,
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
const registered: ResolverReply = { status: 200, body: { found: true, stellarAddress: "G", type: "github" } };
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
  assert.equal(classify("github:a", registered).status, "registered");
  assert.equal(classify("github:a", { status: 404, body: one }).status, "invite");
  assert.equal(classify("a", { status: 404, body: two }).status, "invalid");
  assert.match((classify("a", { status: 404, body: two }) as { reason: string }).reason, /github:a or x:a/);
  assert.equal(classify("a", { status: 404, body: { found: false, candidates: [] } }).status, "invalid");
  assert.equal(classify("a", { status: 300, body: two }).status, "invalid");
  assert.equal(classify("a", { status: 500, body: one }).status, "unchecked");
  assert.equal(classify("github:a", { status: 503, body: one }).status, "unchecked");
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
  const rows = parseRound("github:ok,1\ndown,1", XLM);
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
  assert.deepEqual(calls, ["github:ok", "down", "down"]);
});

const reg = (handle: string, address = `G-${handle}`): HandleCheck => ({ status: "registered", handle, address });
const inv = (handle: string): HandleCheck => ({ status: "invite", handle });

test("classify returns the canonical handle, not the typed text", () => {
  const typed = classify(" @Some-Dev", { status: 404, body: { found: false, candidates: [candidate("github:some-dev")] } });
  assert.deepEqual(typed, { status: "invite", handle: "github:some-dev" });
  const found = classify("X:Alice", {
    status: 200,
    body: { found: true, stellarAddress: "GA", zeekPayPubKey: "k", type: "x" },
  });
  assert.deepEqual(found, { status: "registered", handle: "@alice", address: "GA", pubKeyHex: "k" });
});

const foundOn = (type: HandleTypeId): ResolverReply => ({
  status: 200,
  body: { found: true, stellarAddress: "G", type },
});
const isPayable = (typed: string, reply: ResolverReply) =>
  planRound([{ line: 1, handle: typed, amountText: "1", stroops: 1n }], new Map([[handleKey(typed), classify(typed, reply)]]), [], new Set())[0].payable;

test("a name that fits several platforms is not paid to whoever has it on one", () => {
  for (const typed of ["alice", "@alice", "Alice"]) {
    const check = classify(typed, foundOn("telegram"));
    assert.deepEqual(check, {
      status: "invalid",
      reason: "Could mean more than one account. Found telegram:alice. Write that if it is who you mean.",
    });
    assert.equal(isPayable(typed, foundOn("telegram")), false);
  }
  // "@alice" is also how X handles are stored, but it does not say X.
  for (const typed of ["alice", "@alice", " @Alice"]) {
    assert.deepEqual(classify(typed, foundOn("x")), {
      status: "invalid",
      reason: "Could mean more than one account. Found x:alice. Write that if it is who you mean.",
    });
    assert.equal(isPayable(typed, foundOn("x")), false);
  }
});

test("x:alice is paid and a typed @alice in the same list is not", async () => {
  const rows = parseRound("x:alice,1\n@alice,2", XLM);
  const checks = await checkHandles(rows, new Map(), { resolve: async () => foundOn("x"), sleep: noSleep });
  const plan = planRound(rows, checks, [], new Set([1, 2]));
  assert.deepEqual(plan.map((p) => p.payable), [true, false]);
  assert.equal(plan[0].check?.handle, "@alice");
  assert.match(plan[1].problem!, /Found x:alice/);
});

/** Text around, or inside, an address that must not count as an address. */
const NOT_ADDRESSES = [
  "mailto:bob@example.com",
  "email:bob@example.com",
  "google:bob@example.com",
  "x:bob@example.com",
  "<bob@example.com>",
  "Bob<bob@example.com>",
  "'bob@example.com'",
  "'bob@example.com",
  "bob@example.com.",
  "bob@exam\u200bple.com",
  "bob@example.com\u200b",
  "b\u00adob@example.com",
  "b\u043eb@example.com",
];

test("a decorated address is not paid, whatever the resolver says", () => {
  for (const typed of NOT_ADDRESSES) {
    // An older resolver offers the text itself as an invite.
    const reply = { status: 404, body: { found: false, candidates: [candidate(handleKey(typed))] } };
    for (const r of [reply, foundOn("google")]) {
      assert.deepEqual(classify(typed, r), { status: "invalid", reason: "Not a handle Bullet can pay." }, typed);
      assert.equal(isPayable(typed, r), false, typed);
    }
  }
});

test("a decorated second line does not pay the same person twice", async () => {
  for (const typed of NOT_ADDRESSES) {
    const rows = parseRound(`bob@example.com,1\n${typed},1`, XLM);
    const checks = await checkHandles(rows, new Map(), {
      resolve: async (h) =>
        h === "bob@example.com"
          ? foundOn("google")
          : { status: 404, body: { found: false, candidates: [candidate(handleKey(h))] } },
      sleep: noSleep,
    });
    const plan = planRound(rows, checks, [], new Set());
    assert.deepEqual(plan.map((p) => p.payable), [true, false], typed);
    assert.equal(plan[1].problem, "Not a handle Bullet can pay.", typed);
  }
});

test("ordinary addresses are paid", () => {
  for (const typed of ["bob+pay@example.com", "bob.b.smith@mail.example.co.uk", "bob-b_1@my-example2.com", "o'brien@example.com"]) {
    assert.deepEqual(classify(typed, foundOn("google")), { status: "registered", handle: typed, address: "G", pubKeyHex: undefined });
    assert.deepEqual(classify(typed, { status: 404, body: { found: false, candidates: [candidate(typed)] } }), { status: "invite", handle: typed });
  }
});

test("text that names one account is accepted", () => {
  const cases: [string, HandleTypeId, string][] = [
    ["telegram:alice", "telegram", "telegram:alice"],
    ["Telegram:Alice", "telegram", "telegram:alice"],
    ["x:alice", "x", "@alice"],
    ["github:@alice", "github", "github:alice"],
    // Only GitHub allows a hyphen, only Discord a period.
    ["some-dev", "github", "github:some-dev"],
    ["a.b", "discord", "discord:a.b"],
    // Google and email both read an address, as the same account.
    ["Bob@Example.com", "google", "bob@example.com"],
    ["bob@example.com", "email", "bob@example.com"],
  ];
  for (const [typed, type, handle] of cases) {
    const check = classify(typed, foundOn(type));
    assert.equal(check.status, "registered", typed);
    assert.equal((check as { handle: string }).handle, handle);
    assert.equal(isPayable(typed, foundOn(type)), true, typed);
  }
});

test("a match on a handle type this app does not know is not paid", () => {
  const reply = { status: 200, body: { found: true, stellarAddress: "G" } };
  assert.equal(classify("github:a", reply).status, "unchecked");
  assert.equal(isPayable("github:a", reply), false);
});

test("one leftover candidate does not turn a bare name into an invite", () => {
  // "a" fits X and GitHub. GitHub could not confirm it, so only X came back.
  const reply = { status: 404, body: { found: false, candidates: [candidate("@a")] } };
  assert.match((classify("a", reply) as { reason: string }).reason, /Write x:a if that is who you mean/);
  assert.equal(isPayable("a", reply), false);
  assert.match((classify("@a", reply) as { reason: string }).reason, /Write x:a if that is who you mean/);
  assert.equal(isPayable("@a", reply), false);
  assert.deepEqual(classify("x:a", reply), { status: "invite", handle: "@a" });
});

test("a failed lookup is not paid", () => {
  const candidates = [candidate("github:a")];
  assert.equal(isPayable("github:a", { status: 404, body: { found: false, candidates } }), true);
  assert.equal(isPayable("github:a", { status: 503, body: { found: false, candidates } }), false);
});

test("messages suggest text that is then accepted", () => {
  const reason = (typed: string, reply: ResolverReply) => (classify(typed, reply) as { reason: string }).reason;
  const invite = (handle: string): ResolverReply => ({ status: 404, body: { found: false, candidates: [candidate(handle)] } });
  const several = { found: false, candidates: [candidate("@alice"), candidate("telegram:alice")] };
  // "@alice" is what was typed, so suggesting it would go round in circles.
  for (const status of [300, 404])
    assert.match(reason("@alice", { status, body: several }), /Write x:alice or telegram:alice\./);
  assert.match(reason("alice", foundOn("x")), /Found x:alice\. Write that/);
  assert.deepEqual(classify("x:alice", invite("@alice")), { status: "invite", handle: "@alice" });
  assert.equal(isPayable("x:alice", invite("@alice")), true);
  assert.equal(isPayable("x:alice", foundOn("x")), true);
  assert.equal(isPayable("telegram:alice", invite("telegram:alice")), true);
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
