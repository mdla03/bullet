// Payout round: parse a pasted list of "handle, amount" lines, check every
// handle against the resolver, decide which lines may be paid and run them one
// at a time. The payment itself is in round_payment.ts.

import { enabledHandleTypes, getHandleType, type ResolveResult } from "@zeekpay/shared";
import { parseAmountInput, type TokenConfig } from "./amount";
import { amountLabel, shortAddress, type PaymentRecord, type PriorPayment, type PayResult, type RecordStatus } from "./round_payment";

export const MAX_ROWS = 100;
/** The backend sets up at most 5 invites per 10 minutes, with its own funds. */
export const MAX_INVITES = 5;

export interface RoundRow {
  /** 1-based line in the pasted text, so an error can be found. */
  line: number;
  handle: string;
  amountText: string;
  stroops?: bigint;
  error?: string;
}

export function parseRound(text: string, token: TokenConfig): RoundRow[] {
  const rows: RoundRow[] = [];
  text.split("\n").forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const cells = line.split(/[,;\t]/).map((c) => c.trim().replace(/^"(.*)"$/, "$1"));
    const [handle = "", amountText = ""] = cells;
    // A spreadsheet export usually starts with a header row.
    if (rows.length === 0 && /^handle$/i.test(handle)) return;
    const row: RoundRow = { line: i + 1, handle, amountText };
    const amount = parseAmountInput(amountText, token);
    // "name,1,000" is a thousands separator, not two amounts.
    if (cells.length > 2 && /^[^,]*,\s*\d{1,3}(,\d{3})+(\.\d+)?$/.test(line))
      row.error = "Write the amount without commas, like 1000.";
    else if (cells.length !== 2) row.error = "Write one handle and one amount, separated by a comma.";
    else if (!handle) row.error = "Missing handle.";
    else if (amount.stroops === undefined) row.error = amount.error;
    else row.stroops = amount.stroops;
    rows.push(row);
  });
  return rows;
}

/** `handle` is the canonical form ("github:some-dev"), the one the backend
 *  matches an invite against when its owner signs up. */
export type HandleCheck =
  | { status: "registered"; handle: string; address: string; pubKeyHex?: string }
  | { status: "invite"; handle: string }
  | { status: "invalid"; reason: string }
  /** The resolver could not answer. Says nothing about the handle. */
  | { status: "unchecked"; reason: string };

export interface ResolverReply {
  status: number;
  body: Partial<ResolveResult>;
}

/** Every account the typed text could name. "alice" and "@alice" fit several
 *  platforms, "x:alice" only one. Google and email read an address the same. */
const readings = (typed: string) => [...new Set(enabledHandleTypes().flatMap((t) => t.parse(typed) ?? []))];

/** What to write in the list for a canonical handle. "@name" is also a reading
 *  of names on other platforms, so X is spelled out. */
const listForm = (handle: string) => handle.replace(/^@/, "x:");

/** Only a 404 means "nobody owns this handle". Any other failure must not turn
 *  into an invite, which would send money to someone who may already be here. */
export function classify(typed: string, { status, body }: ResolverReply): HandleCheck {
  const accounts = readings(typed);
  // Decided here, whatever the resolver made of the text.
  if (accounts.length === 0) return { status: "invalid", reason: "Not a handle Bullet can pay." };
  const named = accounts.length === 1 ? accounts[0] : undefined;
  if (status === 200 && body.found && body.stellarAddress) {
    const handle = body.type && getHandleType(body.type)?.parse(typed);
    // Without the matched handle there is no telling who would be paid.
    if (!handle) return { status: "unchecked", reason: "The resolver could not check this handle." };
    // The resolver matches a bare name on any platform. A round cannot be
    // refunded, so the list itself has to say which account it means.
    if (handle !== named)
      return {
        status: "invalid",
        reason: `Could mean more than one account. Found ${listForm(handle)}. Write that if it is who you mean.`,
      };
    return { status: "registered", handle, address: body.stellarAddress, pubKeyHex: body.zeekPayPubKey };
  }
  const candidates = body.candidates ?? [];
  const names = candidates.map((c) => listForm(c.handle)).join(" or ");
  if (status === 300 || (status === 404 && candidates.length > 1))
    return { status: "invalid", reason: `Matches more than one account. Write ${names}.` };
  if (status === 404) {
    if (candidates.length === 0) return { status: "invalid", reason: "Not a handle Bullet can pay." };
    // One candidate can still be a guess: the resolver drops a GitHub name it
    // could not confirm.
    const [{ handle }] = candidates;
    if (handle !== named)
      return { status: "invalid", reason: `Could mean more than one account. Write ${listForm(handle)} if that is who you mean.` };
    return { status: "invite", handle };
  }
  return { status: "unchecked", reason: "The resolver could not check this handle." };
}

export interface LookupDeps {
  resolve: (handle: string) => Promise<ResolverReply>;
  sleep: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number, waiting: boolean) => void;
}

// The resolver allows 20 lookups a minute per address.
const RETRY_MS = 15_000;
const MAX_RETRIES = 5;

export const handleKey = (handle: string) => handle.trim().toLowerCase();

/** Look up each distinct handle once, one at a time. Definite answers are kept
 *  in `cache`, so fixing one line does not spend the rate limit on the rest. */
export async function checkHandles(
  rows: RoundRow[],
  cache: Map<string, HandleCheck>,
  { resolve, sleep, signal, onProgress }: LookupDeps
): Promise<Map<string, HandleCheck>> {
  const handles = new Map(rows.filter((r) => !r.error).map((r) => [handleKey(r.handle), r.handle]));
  const out = new Map<string, HandleCheck>();
  for (const [key, handle] of handles) {
    let check = cache.get(key);
    for (let attempt = 0; !check; attempt++) {
      if (signal?.aborted) return out;
      let reply: ResolverReply | null = null;
      try {
        reply = await resolve(handle);
      } catch {
        // Network failure: reported as unchecked below.
      }
      if (reply?.status === 429 && attempt < MAX_RETRIES) {
        onProgress?.(out.size, handles.size, true);
        await sleep(RETRY_MS);
        continue;
      }
      check = reply ? classify(handle, reply) : { status: "unchecked", reason: "Can't reach the resolver." };
    }
    if (check.status !== "unchecked") cache.set(key, check);
    out.set(key, check);
    onProgress?.(out.size, handles.size, false);
  }
  return out;
}

type Payable = Extract<HandleCheck, { handle: string }>;

/** The same person: one handle, or two handles of one account. */
const samePerson = (
  a: { handle: string; address?: string },
  b: { handle: string; address?: string }
) => a.handle === b.handle || (!!a.address && a.address === b.address);

const person = (c: Payable) => ({
  handle: c.handle,
  address: c.status === "registered" ? c.address : undefined,
});

export interface PlanRow {
  row: RoundRow;
  /** Set when the resolver found someone to pay. */
  check?: Payable;
  /** Why the line can never be paid as written. */
  problem?: string;
  /** Why the line is left out although it could be paid. */
  note?: string;
  /** The note can be overridden with "Pay again". */
  canInclude?: boolean;
  payable: boolean;
}

/**
 * Decide each line. Anyone with a saved payment from this round, and anyone
 * listed twice, is left out unless their line is in `included`. A payment that
 * is not decided yet cannot be overridden: it has to be checked first. Payments
 * from other wallets in this browser count too.
 */
export function planRound(
  rows: RoundRow[],
  checks: Map<string, HandleCheck>,
  records: PriorPayment[],
  included: ReadonlySet<number>
): PlanRow[] {
  const seen: { line: number; who: ReturnType<typeof person> }[] = [];
  return rows.map((row) => {
    if (row.error) return { row, problem: row.error, payable: false };
    const check = checks.get(handleKey(row.handle));
    if (!check || row.stroops === undefined)
      return { row, problem: "Not checked.", payable: false };
    if ("reason" in check) return { row, problem: check.reason, payable: false };
    const who = person(check);
    const twin = seen.find((s) => samePerson(s.who, who));
    seen.push({ line: row.line, who });
    const prior = records.filter((r) => !r.archived && r.status !== "failed" && samePerson(r, who));
    const undecided = prior.find((r) => r.status === "unconfirmed" || r.status === "sending");
    if (undecided)
      return {
        row,
        check,
        note: undecided.sender
          ? `A payment to them from another wallet (${shortAddress(undecided.sender)}) is not confirmed yet. Connect that wallet and check it first.`
          : `A payment of ${amountLabel(undecided)} to them is not confirmed yet. Check it first.`,
        payable: false,
      };
    const own = prior.filter((r) => !r.sender);
    const note = prior.some((r) => r.status === "undetermined")
      ? "An earlier payment may have reached them. If you pay again, they may be paid twice."
      : own.length
        ? `Already paid ${own.map(amountLabel).join(" and ")} in this round.`
        : prior.length
          ? "Already paid from another wallet."
          : twin && `Same person as line ${twin.line}.`;
    return note
      ? { row, check, note, canInclude: true, payable: included.has(row.line) }
      : { row, check, payable: true };
  });
}

export interface RoundSummary {
  payable: number;
  /** Lines with a problem to fix. */
  blocked: number;
  /** Lines left out on purpose. */
  left: number;
  invites: number;
  totalStroops: bigint;
}

/** Totals only the lines that would be sent. */
export function summarize(plan: PlanRow[]): RoundSummary {
  const paid = plan.filter((p) => p.payable);
  const blocked = plan.filter((p) => p.problem).length;
  return {
    payable: paid.length,
    blocked,
    left: plan.length - paid.length - blocked,
    invites: paid.filter((p) => p.check?.status === "invite").length,
    totalStroops: paid.reduce((sum, p) => sum + p.row.stroops!, 0n),
  };
}

export interface RoundPayment {
  row: RoundRow;
  check: Payable;
  status: "pending" | RecordStatus;
  record?: PaymentRecord;
  error?: string;
}

/** One "Pay again" covers one payment. Drop each line whose payment is saved
 *  and may hold money, so paying it once more takes a new choice. */
export function remainingConsent(
  included: ReadonlySet<number>,
  payments: RoundPayment[]
): ReadonlySet<number> {
  const spent = payments.filter((p) => p.record && p.status !== "failed").map((p) => p.row.line);
  return new Set([...included].filter((line) => !spent.includes(line)));
}

export interface SendRoundDeps {
  pay: (row: RoundRow, check: Payable) => Promise<PayResult>;
  onProgress: (payments: RoundPayment[]) => void;
  /** Read after each payment settles, never in the middle of one. */
  shouldStop?: () => boolean;
}

/** Pay the given positions one at a time. Only pending and failed payments are
 *  attempted, whatever is asked for. Later ones stay as they are when a result
 *  asks to stop. */
export async function sendRound(
  payments: RoundPayment[],
  positions: number[],
  { pay, onProgress, shouldStop }: SendRoundDeps
): Promise<RoundPayment[]> {
  const list = [...payments];
  for (const i of positions) {
    const p = list[i];
    if (p.status !== "pending" && p.status !== "failed") continue;
    if (shouldStop?.()) break;
    list[i] = { row: p.row, check: p.check, status: "sending" };
    onProgress([...list]);
    const { stop, ...result } = await pay(p.row, p.check);
    list[i] = { row: p.row, check: p.check, ...result };
    onProgress([...list]);
    if (stop) break;
  }
  return list;
}

// ---- Export ----

export interface CsvRow {
  line: number;
  handle: string;
  amount: string;
  token: string;
  status: string;
  txHash?: string;
  error?: string;
  claimLink?: string;
}

/** Quote a cell, and stop a spreadsheet from running it as a formula. */
function csvCell(value: string | number): string {
  const text = String(value);
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function roundCsv(rows: CsvRow[]): string {
  return [
    ["line", "handle", "amount", "token", "status", "tx_hash", "error", "claim_link"],
    ...rows.map((r) => [
      r.line, r.handle, r.amount, r.token, r.status, r.txHash ?? "", r.error ?? "", r.claimLink ?? "",
    ]),
  ]
    .map((cells) => cells.map(csvCell).join(","))
    .join("\r\n");
}
