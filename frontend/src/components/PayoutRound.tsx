"use client";

import { useRef, useState } from "react";
import { TOKENS, formatUnits } from "@/lib/amount";
import {
  MAX_ROWS,
  checkHandles,
  handleKey,
  parseRound,
  summarize,
  type HandleCheck,
  type RoundRow,
} from "@/lib/payout_round";

const RESOLVER_URL = process.env.NEXT_PUBLIC_RESOLVER_URL ?? "http://localhost:3001";
const MAX_FILE_BYTES = 100_000;

async function resolve(handle: string) {
  const res = await fetch(`${RESOLVER_URL}/resolve?q=${encodeURIComponent(handle)}`);
  return { status: res.status, body: await res.json() };
}

export default function PayoutRound() {
  const [text, setText] = useState("");
  const [tokenId, setTokenId] = useState(TOKENS[0].id);
  const [result, setResult] = useState<{ rows: RoundRow[]; checks: Map<string, HandleCheck> }>();
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const cache = useRef(new Map<string, HandleCheck>());
  const run = useRef<AbortController>(undefined);
  const token = TOKENS.find((t) => t.id === tokenId) ?? TOKENS[0];

  // Results describe one version of the list. Any edit drops them.
  function edit(change: () => void) {
    run.current?.abort();
    change();
    setResult(undefined);
    setProgress("");
    setError("");
  }

  async function upload(file: File | undefined) {
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) return setError("That file is too large.");
    const content = await file.text();
    edit(() => setText(content));
  }

  async function check() {
    const rows = parseRound(text, token);
    if (rows.length === 0) return setError("Add at least one line.");
    if (rows.length > MAX_ROWS) return setError(`A round holds up to ${MAX_ROWS} lines.`);
    run.current?.abort();
    const controller = (run.current = new AbortController());
    setError("");
    setResult(undefined);
    setProgress("Checking handles");
    const checks = await checkHandles(rows, cache.current, {
      resolve,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      signal: controller.signal,
      onProgress: (done, total, waiting) => {
        if (controller.signal.aborted) return;
        setProgress(
          `Checked ${done} of ${total}${waiting ? ". Waiting for the lookup limit" : ""}`
        );
      },
    });
    if (controller.signal.aborted) return;
    setProgress("");
    setResult({ rows, checks });
  }

  const summary = result && summarize(result.rows, result.checks);

  return (
    <>
      <section className="space-y-3 rounded-2xl border border-fog bg-white p-5">
        <div className="flex rounded-full border border-fog p-1">
          {TOKENS.map((t) => (
            <button
              key={t.id}
              onClick={() => edit(() => setTokenId(t.id))}
              aria-pressed={t.id === tokenId}
              className={`flex-1 rounded-full px-3 py-1.5 text-sm font-medium ${
                t.id === tokenId ? "bg-ink text-paper" : "text-graphite hover:text-ink"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <label className="block space-y-1">
          <span className="text-xs text-graphite">One handle and amount per line</span>
          <textarea
            value={text}
            onChange={(e) => edit(() => setText(e.target.value))}
            rows={8}
            spellCheck={false}
            placeholder={"github:alice, 25\nbob@example.com, 10.5"}
            className="w-full rounded-xl border border-fog bg-white px-3 py-2 font-mono text-sm focus:border-ink focus:outline-none"
          />
        </label>
        <label className="block text-xs text-graphite">
          Or upload a CSV file
          <input
            type="file"
            accept=".csv,.txt,text/csv,text/plain"
            onChange={(e) => {
              upload(e.target.files?.[0]);
              e.target.value = "";
            }}
            className="mt-1 block w-full text-xs file:mr-2 file:rounded-full file:border file:border-fog file:bg-white file:px-3 file:py-1"
          />
        </label>
        <button
          onClick={check}
          disabled={!!progress || !text.trim()}
          className="w-full rounded-full bg-ink px-4 py-3 font-semibold text-paper transition-colors hover:bg-ink/85 disabled:opacity-50"
        >
          {progress ? "Checking" : "Check list"}
        </button>
        {progress && <p className="font-mono text-xs text-graphite">{progress}</p>}
        {error && <p className="text-sm text-red-600">{error}</p>}
      </section>

      {result && summary && (
        <section className="space-y-3 rounded-2xl border border-fog bg-white p-5">
          <div>
            <p className="text-xs text-graphite">Total</p>
            <p className="text-3xl font-bold tracking-tight">
              {formatUnits(summary.totalStroops, token)} {token.label}
            </p>
            <p className="text-sm text-graphite">
              {summary.payable} of {result.rows.length} lines can be paid.
              {summary.invites > 0 && ` ${summary.invites} would get a claim link.`}
              {summary.blocked > 0 && " Fix the rest to include them."}
            </p>
          </div>
          <ul className="divide-y divide-fog">
            {result.rows.map((r) => {
              const check = result.checks.get(handleKey(r.handle));
              const problem =
                r.error ?? (check && "reason" in check ? check.reason : undefined);
              return (
                <li key={r.line} className="py-2">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="min-w-0 truncate font-mono text-sm">{r.handle || `Line ${r.line}`}</p>
                    <p className="shrink-0 text-sm font-bold tracking-tight">
                      {r.stroops === undefined ? "" : r.amountText}
                    </p>
                  </div>
                  <p className={`text-xs ${problem ? "text-red-600" : "text-graphite"}`}>
                    {problem
                      ? `Line ${r.line}. ${problem}`
                      : check?.status === "invite"
                        ? "Not on Bullet yet. Would get a claim link."
                        : "Registered"}
                  </p>
                </li>
              );
            })}
          </ul>
          <p className="text-xs text-graphite">
            This checks the list only. Sending a round is not available yet.
          </p>
        </section>
      )}
    </>
  );
}
