// Payout round: parse a pasted list of "handle, amount" lines, check every
// handle against the resolver and total what would be sent. Nothing here
// moves money.

import type { ResolveResult } from "@zeekpay/shared";
import { parseAmountInput, type TokenConfig } from "./amount";

export const MAX_ROWS = 100;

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

export type HandleCheck =
  | { status: "registered" }
  | { status: "invite" }
  | { status: "invalid"; reason: string }
  /** The resolver could not answer. Says nothing about the handle. */
  | { status: "unchecked"; reason: string };

export interface ResolverReply {
  status: number;
  body: Partial<ResolveResult>;
}

/** Only a 404 means "nobody owns this handle". Any other failure must not turn
 *  into an invite, which would send money to someone who may already be here. */
export function classify({ status, body }: ResolverReply): HandleCheck {
  if (status === 200 && body.found && body.stellarAddress) return { status: "registered" };
  const candidates = body.candidates ?? [];
  const names = candidates.map((c) => c.handle).join(" or ");
  if (status === 300 || (status === 404 && candidates.length > 1))
    return { status: "invalid", reason: `Matches more than one account. Write ${names}.` };
  if (status === 404)
    return candidates.length === 1
      ? { status: "invite" }
      : { status: "invalid", reason: "Not a handle Bullet can pay." };
  return { status: "unchecked", reason: "The resolver could not check this handle." };
}

export interface CheckDeps {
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
  { resolve, sleep, signal, onProgress }: CheckDeps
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
      check = reply ? classify(reply) : { status: "unchecked", reason: "Can't reach the resolver." };
    }
    if (check.status !== "unchecked") cache.set(key, check);
    out.set(key, check);
    onProgress?.(out.size, handles.size, false);
  }
  return out;
}

export interface RoundSummary {
  payable: number;
  blocked: number;
  invites: number;
  totalStroops: bigint;
}

export type PaymentStatus = "pending" | "sending" | "sent" | "failed";

export interface RoundPayment {
  row: RoundRow;
  check: HandleCheck;
  status: PaymentStatus;
  txHash?: string;
  error?: string;
}

export interface SendOneDeps {
  sendOne: (row: RoundRow, check: HandleCheck) => Promise<{ txHash: string }>;
  onProgress: (payments: RoundPayment[]) => void;
}

/** Send each payable row sequentially, one at a time. Calls onProgress after
 *  each row settles. Returns the final RoundPayment[]. */
export async function sendRound(
  rows: RoundRow[],
  checks: Map<string, HandleCheck>,
  { sendOne, onProgress }: SendOneDeps
): Promise<RoundPayment[]> {
  const payments: RoundPayment[] = rows
    .filter((r) => {
      const status = checks.get(handleKey(r.handle))?.status;
      return r.stroops !== undefined && (status === "registered" || status === "invite");
    })
    .map((r) => ({
      row: r,
      check: checks.get(handleKey(r.handle))!,
      status: "pending" as PaymentStatus,
    }));

  for (let i = 0; i < payments.length; i++) {
    payments[i] = { ...payments[i], status: "sending" };
    onProgress([...payments]);
    try {
      const { txHash } = await sendOne(payments[i].row, payments[i].check);
      payments[i] = { ...payments[i], status: "sent", txHash };
    } catch (e) {
      payments[i] = {
        ...payments[i],
        status: "failed",
        error: e instanceof Error ? e.message : String(e),
      };
    }
    onProgress([...payments]);
  }
  return payments;
}

/** Totals only the lines that could be sent. */
export function summarize(rows: RoundRow[], checks: Map<string, HandleCheck>): RoundSummary {
  const s: RoundSummary = { payable: 0, blocked: 0, invites: 0, totalStroops: 0n };
  for (const r of rows) {
    const status = checks.get(handleKey(r.handle))?.status;
    if (r.stroops === undefined || (status !== "registered" && status !== "invite")) {
      s.blocked++;
      continue;
    }
    s.payable++;
    if (status === "invite") s.invites++;
    s.totalStroops += r.stroops;
  }
  return s;
}
