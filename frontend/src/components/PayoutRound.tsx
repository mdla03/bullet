"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { TOKENS, formatUnits } from "@/lib/amount";
import { encodeClaimLink } from "@/lib/claim_link";
import { displayCanonical } from "@/lib/handle-ui";
import {
  MAX_INVITES,
  MAX_ROWS,
  checkHandles,
  handleKey,
  parseRound,
  planRound,
  remainingConsent,
  roundCsv,
  sendRound,
  summarize,
  type CsvRow,
  type HandleCheck,
  type RoundPayment,
  type RoundRow,
} from "@/lib/payout_round";
import {
  amountLabel,
  amountParts,
  archiveSettled,
  checkPayment,
  listOtherRecords,
  listRecords,
  needsLink,
  payOne,
  requireSender,
  retryDelivery,
  runExclusive,
  type PaymentRecord,
  type PriorPayment,
} from "@/lib/round_payment";
import { roundStore, type SavedRecord } from "@/lib/round_store";
import {
  AlertCircleIcon,
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  LoaderIcon,
  RefreshIcon,
} from "@/components/icons";
import {
  FreighterGate,
  useFreighterGate,
} from "@/components/FreighterGate";
import { LobstrDisconnect } from "@/components/ConnectWallet";

const RESOLVER_URL = process.env.NEXT_PUBLIC_RESOLVER_URL ?? "http://localhost:3001";
const FRONTEND_URL = process.env.NEXT_PUBLIC_FRONTEND_URL ?? "https://sendbullet.xyz";
const NETWORK_PASSPHRASE =
  process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015";
const MAX_FILE_BYTES = 100_000;

const PRIMARY =
  "w-full rounded-full bg-ink px-4 py-3 font-semibold text-paper transition-colors hover:bg-ink/85 disabled:opacity-50";
const SECONDARY =
  "w-full rounded-full border border-ink px-4 py-3 font-semibold text-ink transition-colors hover:bg-paper disabled:opacity-50";
const SMALL =
  "flex w-fit items-center gap-1 rounded-full border border-fog px-2.5 py-1 text-xs font-medium text-graphite transition-colors hover:border-graphite hover:text-ink disabled:opacity-50";

async function resolve(handle: string) {
  const res = await fetch(`${RESOLVER_URL}/resolve?q=${encodeURIComponent(handle)}`);
  return { status: res.status, body: await res.json() };
}

const linkFor = (r: PaymentRecord) => encodeClaimLink(r.payload, FRONTEND_URL);

/** Unconfirmed rows export their link too: it is a copy of the secret, and the
 *  status column says the payment is not confirmed. */
const csvLink = (r?: PaymentRecord) =>
  r && (needsLink(r) || r.status === "unconfirmed" || r.status === "sending") ? linkFor(r) : undefined;

function download(rows: CsvRow[]) {
  const url = URL.createObjectURL(new Blob([roundCsv(rows)], { type: "text/csv" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = "payout-round.csv";
  a.click();
  URL.revokeObjectURL(url);
}

/** The status to show for a saved payment. While the saved list is on screen
 *  nobody here is sending, so a record still marked "sending" was interrupted,
 *  or belongs to another tab. */
const savedStatus = (r: PaymentRecord) => (r.status === "sending" ? "unconfirmed" : r.status);

const STATUS_TEXT = {
  pending: "Pending",
  sending: "Sending",
  sent: "Sent",
  undelivered: "Paid, not delivered",
  unconfirmed: "Not confirmed",
  undetermined: "Cannot be determined",
  failed: "Not paid",
} as const;

function StatusChip({ status, record }: { status: RoundPayment["status"]; record?: PaymentRecord }) {
  const hash = status !== "failed" && status !== "sending" ? record?.tx?.hash : undefined;
  return (
    <span
      className={`flex shrink-0 items-center gap-1 text-xs ${
        status === "sent" ? "text-signal" : status === "failed" ? "text-red-600" : "text-graphite"
      }`}
    >
      {status === "sending" && <LoaderIcon className="h-3.5 w-3.5 animate-spin" />}
      {status === "sent" && <CheckIcon className="h-3.5 w-3.5" />}
      {(status === "undelivered" || status === "unconfirmed" || status === "undetermined") && (
        <AlertCircleIcon className="h-3.5 w-3.5 text-amber" />
      )}
      {STATUS_TEXT[status]}
      {hash && (
        <a
          href={`https://stellar.expert/explorer/testnet/tx/${hash}`}
          target="_blank"
          rel="noreferrer"
          aria-label={`View transaction ${hash.slice(0, 8)} on stellar.expert`}
          className="inline-flex items-center gap-0.5 font-mono hover:underline"
        >
          {hash.slice(0, 8)}
          <ExternalLinkIcon className="h-3 w-3" />
        </a>
      )}
    </span>
  );
}

function CopyLinkButton({ record, name }: { record: PaymentRecord; name: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      onClick={async () => {
        await navigator.clipboard.writeText(linkFor(record));
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      }}
      aria-label={`Copy claim link for ${name}`}
      className={SMALL}
    >
      {copied ? <CheckIcon className="h-3 w-3" /> : <CopyIcon className="h-3 w-3" />}
      {copied ? "Copied" : "Copy claim link"}
    </button>
  );
}

/** What went wrong with a payment, and what the sender can do about it. */
function PaymentActions({
  record,
  status,
  error,
  disabled,
  onAct,
  onRetry,
}: {
  record?: PaymentRecord;
  status: RoundPayment["status"];
  error?: string;
  disabled: boolean;
  onAct: (r: PaymentRecord, action: "check" | "deliver") => void;
  onRetry?: { name: string; run: () => void };
}) {
  const name = record ? displayCanonical(record.handle) : "";
  // Only an email address is contacted. X handles start with "@", others have none.
  const byHand =
    record && status === "sent" && needsLink(record) && record.handle.indexOf("@") <= 0
      ? "Bullet does not contact them. Send them the link yourself."
      : undefined;
  return (
    <>
      {(error || byHand) && (
        <p
          role={error ? "alert" : undefined}
          className={`mt-1 break-words text-xs ${status === "failed" ? "text-red-600" : "text-graphite"}`}
        >
          {error ?? byHand}
        </p>
      )}
      <div className="mt-1.5 flex flex-wrap gap-1.5 empty:hidden">
        {status === "failed" && onRetry && (
          <button
            onClick={onRetry.run}
            disabled={disabled}
            aria-label={`Retry payment to ${onRetry.name}`}
            className={SMALL}
          >
            <RefreshIcon className="h-3 w-3" />
            Retry payment
          </button>
        )}
        {record && status === "undelivered" && record.delivery.kind !== "none" && (
          <button
            onClick={() => onAct(record, "deliver")}
            disabled={disabled}
            aria-label={`Retry delivery to ${name}`}
            className={SMALL}
          >
            <RefreshIcon className="h-3 w-3" />
            Retry delivery
          </button>
        )}
        {record && (status === "unconfirmed" || status === "undetermined") && (
          <button
            onClick={() => onAct(record, "check")}
            disabled={disabled}
            aria-label={`Check payment to ${name}`}
            className={SMALL}
          >
            <RefreshIcon className="h-3 w-3" />
            Check payment
          </button>
        )}
        {record && status === record.status && needsLink(record) && (
          <CopyLinkButton record={record} name={name} />
        )}
      </div>
    </>
  );
}

function ExportButton({ rows }: { rows: () => CsvRow[] }) {
  return (
    <div className="space-y-1.5">
      <button onClick={() => download(rows())} className={SECONDARY}>
        Export CSV
      </button>
      <p className="text-xs text-graphite">
        The file includes claim links. Anyone who has a claim link can claim that payment, so share it carefully.
      </p>
    </div>
  );
}

export default function PayoutRound() {
  const [text, setText] = useState("");
  const [tokenId, setTokenId] = useState(TOKENS[0].id);
  const [result, setResult] = useState<{ rows: RoundRow[]; checks: Map<string, HandleCheck> }>();
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [payments, setPayments] = useState<RoundPayment[]>([]);
  /** Lines the sender chose to pay although they were left out. */
  const [included, setIncluded] = useState<ReadonlySet<number>>(new Set());
  /** The connected wallet. undefined: not asked yet. null: it does not say
   *  without a prompt, as in Freighter's mobile browser. */
  const [address, setAddress] = useState<string | null>();
  /** The wallet paying the round on screen. */
  const [sender, setSender] = useState<string>();
  const [records, setRecords] = useState<PaymentRecord[]>([]);
  /** Payments by other wallets in this browser. Only matched, never shown. */
  const [others, setOthers] = useState<PriorPayment[]>([]);
  const [balance, setBalance] = useState<bigint | null>(null);
  /** Saved payments were looked up, so the plan accounts for them. */
  const [loaded, setLoaded] = useState(false);
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const cache = useRef(new Map<string, HandleCheck>());
  const checking = useRef<AbortController>(undefined);
  const busy = useRef(false);
  const stop = useRef(false);
  const token = TOKENS.find((t) => t.id === tokenId) ?? TOKENS[0];
  const gate = useFreighterGate();

  const load = useCallback((addr: string, saved: SavedRecord[]) => {
    const own = listRecords(addr, saved);
    setAddress(addr);
    setRecords(own);
    const rest = listOtherRecords(addr, saved);
    setOthers(rest);
    return [...own, ...rest];
  }, []);

  /** For display. When the disk copy cannot be read, what localStorage has is
   *  still shown, and paying is refused by runExclusive. */
  const readSaved = useCallback(
    () =>
      roundStore.load().catch((e: Error): SavedRecord[] => {
        setError(e.message);
        return [];
      }),
    []
  );

  // Show saved payments for the connected address. Other tabs and wallet
  // switches change them, so reload on those too.
  useEffect(() => {
    if (gate.state !== "ready") return;
    let cancelled = false;
    const refresh = async () => {
      if (busy.current) return;
      const saved = await readSaved();
      const { freighterGetAddressIfAllowed } = await import("@/lib/freighter");
      const addr = await freighterGetAddressIfAllowed();
      if (cancelled || busy.current) return;
      setLoaded(true);
      if (!addr) return setAddress((a) => a ?? null);
      try {
        load(addr, saved);
      } catch (e) {
        setError((e as Error).message);
      }
    };
    refresh();
    const events = ["focus", "storage", "bullet:send-complete"];
    events.forEach((e) => window.addEventListener(e, refresh));
    return () => {
      cancelled = true;
      events.forEach((e) => window.removeEventListener(e, refresh));
    };
  }, [gate.state, load, readSaved]);

  // Leaving the page lets the current payment settle and starts no other.
  useEffect(() => {
    stop.current = false;
    return () => {
      stop.current = true;
    };
  }, []);
  useEffect(() => {
    if (!running) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [running]);

  const started = payments.length > 0;
  const hasResult = !!result;
  useEffect(() => {
    if (!hasResult || !address || started) return;
    let cancelled = false;
    setBalance(null);
    (async () => {
      const { fetchTokenBalance } = await import("@/lib/balance");
      const b = await fetchTokenBalance(tokenId, address);
      if (!cancelled) setBalance(b);
    })();
    return () => {
      cancelled = true;
    };
  }, [hasResult, address, tokenId, started]);

  // Results describe one version of the list. Any edit drops them. Payments
  // already made stay saved and are matched again on the next check.
  function reset() {
    checking.current?.abort();
    setResult(undefined);
    setProgress("");
    setError("");
    setPayments([]);
    setIncluded(new Set());
  }

  function edit(change: () => void) {
    if (busy.current) return;
    change();
    reset();
  }

  async function upload(file: File | undefined) {
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) return setError("That file is too large.");
    const content = await file.text();
    edit(() => setText(content));
  }

  async function check() {
    if (busy.current) return;
    const rows = parseRound(text, token);
    if (rows.length === 0) return setError("Add at least one line.");
    if (rows.length > MAX_ROWS) return setError(`A round holds up to ${MAX_ROWS} lines.`);
    reset();
    const controller = (checking.current = new AbortController());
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

  /** Everything that touches a payment goes through here, one at a time. */
  async function guarded(getAddress: () => Promise<string>, fn: (addr: string, saved: SavedRecord[]) => Promise<void>) {
    if (busy.current) return;
    setError("");
    setRunning(true);
    try {
      await runExclusive(busy, navigator.locks, roundStore, getAddress, fn);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
      setStopping(false);
    }
  }

  const connect = async () =>
    (await (await import("@/lib/freighter")).freighterRequestAccess()).address;

  function pay(list: RoundPayment[], positions: number[]) {
    if (!result || busy.current) return;
    stop.current = false;
    return guarded(connect, async (addr, saved) => {
      if (started) requireSender(sender, addr);
      // Another tab or another wallet may have saved payments since the check.
      const fresh = planRound(result.rows, result.checks, load(addr, saved), included);
      const lines = new Set(positions.map((i) => list[i].row.line));
      if (fresh.some((p) => lines.has(p.row.line) && !p.payable)) {
        setPayments([]);
        setIncluded(new Set());
        throw new Error("Some of these people already have a payment. Review the list, then send again.");
      }
      const [{ fetchTokenBalance }, { realPayDeps }, { freighterSignTransaction }] = await Promise.all([
        import("@/lib/balance"),
        import("@/lib/round_payment_deps"),
        import("@/lib/freighter"),
      ]);
      const total = positions.reduce((sum, i) => sum + list[i].row.stroops!, 0n);
      const available = await fetchTokenBalance(token.id, addr);
      setBalance(available);
      if (available !== null && total > available) throw new Error(shortMessage(available));
      const deps = realPayDeps(addr, (xdr) => freighterSignTransaction(xdr, NETWORK_PASSPHRASE));
      setSender(addr);
      await sendRound(list, positions, {
        pay: (row, c) =>
          payOne(
            addr,
            {
              line: row.line,
              stroops: row.stroops!,
              tokenId: token.id,
              handle: c.handle,
              ...(c.status === "registered" && { address: c.address, pubKeyHex: c.pubKeyHex }),
            },
            deps
          ),
        onProgress: (p) => {
          setPayments(p);
          setIncluded((lines) => remainingConsent(lines, p));
          setRecords(listRecords(addr));
        },
        shouldStop: () => stop.current,
      });
    });
  }

  async function showSaved() {
    setError("");
    try {
      load(await connect(), await readSaved());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  /** `owner` is the wallet that made the payment. Neither action needs it to be
   *  connected. */
  function act(r: PaymentRecord, action: "check" | "deliver", owner?: string | null) {
    if (!owner) return;
    return guarded(
      async () => owner,
      async (addr) => {
        const { realCheckDeps } = await import("@/lib/round_payment_deps");
        const run = action === "check" ? checkPayment : retryDelivery;
        const next = await run(addr, r.payload.secret, realCheckDeps);
        if (addr === address) setRecords(listRecords(addr));
        setPayments((list) =>
          list.map((p) =>
            p.record?.payload.secret === r.payload.secret
              ? { ...p, record: next, status: next.status, error: next.error }
              : p
          )
        );
      }
    );
  }

  const shortMessage = (available: bigint) =>
    `Not enough ${token.label}. You have ${formatUnits(available, token)} ${token.label}.`;

  const plan = result && planRound(result.rows, result.checks, [...records, ...others], included);
  const summary = plan && summarize(plan);
  // Once started, the round is its payments, not what the plan would now allow.
  const total = started
    ? payments.reduce((sum, p) => sum + p.row.stroops!, 0n)
    : summary?.totalStroops ?? 0n;
  const waiting = payments.flatMap((p, i) => (p.status === "pending" ? [i] : []));
  const paused = payments.some((p) => p.status === "unconfirmed");
  const current = payments.findIndex((p) => p.status === "sending");
  const tooManyInvites = !started && !!summary && summary.invites > MAX_INVITES;
  const short = !started && balance !== null && total > balance;

  const shown = new Set(payments.map((p) => p.record?.payload.secret));
  const saved = records.filter((r) => !r.archived && !shown.has(r.payload.secret));
  const listed = saved.filter((r) => r.status !== "sent" || needsLink(r));
  const settled = saved.some((r) => r.status === "sent" || r.status === "failed");

  return (
    <>
      {!address && (gate.state === "needs-connect" || (gate.state === "ready" && address === null)) && (
        <button onClick={showSaved} disabled={running} className={SECONDARY}>
          Show saved payments
        </button>
      )}

      {saved.length > 0 && current < 0 && (
        <section className="space-y-3 rounded-2xl border border-fog bg-white p-5">
          <div>
            <h2 className="font-bold tracking-tight">Saved payments</h2>
            <p className="text-xs text-graphite">
              Kept in this browser for the connected wallet. People already paid here are left out of a new list.
            </p>
          </div>
          <ul className="divide-y divide-fog">
            {listed.map((r) => {
              const status = savedStatus(r);
              return (
                <li key={r.payload.secret} className="py-2">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="min-w-0 truncate font-mono text-sm">{r.handle}</p>
                    <p className="shrink-0 text-sm font-bold tracking-tight">{amountLabel(r)}</p>
                  </div>
                  <StatusChip status={status} record={r} />
                  <PaymentActions
                    record={r}
                    status={status}
                    error={r.status === "sending" ? "This payment was interrupted. It may have gone through." : r.error}
                    disabled={running}
                    onAct={(r, action) => act(r, action, address)}
                  />
                </li>
              );
            })}
          </ul>
          {saved.length > listed.length && (
            <p className="text-xs text-graphite">
              {saved.length - listed.length} more paid and delivered.
            </p>
          )}
          <ExportButton
            rows={() =>
              saved.map((r) => ({
                line: r.line,
                handle: r.handle,
                ...amountParts(r),
                status: savedStatus(r),
                txHash: r.tx?.hash,
                error: r.error,
                claimLink: csvLink(r),
              }))
            }
          />
          {settled && (
            <div className="space-y-1.5">
              <button
                onClick={() =>
                  address &&
                  guarded(
                    async () => address,
                    async (addr, saved) => {
                      archiveSettled(addr);
                      load(addr, saved);
                    }
                  )
                }
                disabled={running}
                className={SECONDARY}
              >
                Start a new round
              </button>
              <p className="text-xs text-graphite">
                Removes finished payments from this list, so those people can be paid again. Copy the claim links you still need first.
              </p>
            </div>
          )}
        </section>
      )}

      <section className="space-y-3 rounded-2xl border border-fog bg-white p-5">
        <div className="flex rounded-full border border-fog p-1">
          {TOKENS.map((t) => (
            <button
              key={t.id}
              onClick={() => edit(() => setTokenId(t.id))}
              disabled={running}
              aria-pressed={t.id === tokenId}
              className={`flex-1 rounded-full px-3 py-1.5 text-sm font-medium disabled:opacity-50 ${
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
            disabled={running}
            rows={8}
            spellCheck={false}
            placeholder={"github:alice, 25\nbob@example.com, 10.5"}
            className="w-full rounded-xl border border-fog bg-white px-3 py-2 font-mono text-sm focus:border-ink focus:outline-none disabled:opacity-50"
          />
        </label>
        <label className="block text-xs text-graphite">
          Or upload a CSV file
          <input
            type="file"
            accept=".csv,.txt,text/csv,text/plain"
            disabled={running}
            onChange={(e) => {
              upload(e.target.files?.[0]);
              e.target.value = "";
            }}
            className="mt-1 block w-full text-xs file:mr-2 file:rounded-full file:border file:border-fog file:bg-white file:px-3 file:py-1 disabled:opacity-50"
          />
        </label>
        <button onClick={check} disabled={running || !!progress || !text.trim()} className={PRIMARY}>
          {progress ? "Checking" : "Check list"}
        </button>
        <div aria-live="polite" className="font-mono text-xs text-graphite">
          {progress}
        </div>
        {error && (
          <p role="alert" className="break-words text-sm text-red-600">
            {error}
          </p>
        )}
      </section>

      {plan && summary && (
        <section className="space-y-3 rounded-2xl border border-fog bg-white p-5">
          <div>
            <p className="text-xs text-graphite">Total</p>
            <p className="text-3xl font-bold tracking-tight">
              {formatUnits(total, token)} {token.label}
            </p>
            {!started && (
              <p className="text-sm text-graphite">
                {summary.payable} of {plan.length} lines will be paid.
                {summary.left > 0 && ` ${summary.left} left out.`}
                {summary.blocked > 0 && ` ${summary.blocked} to fix.`}
              </p>
            )}
            {!started && summary.invites > 0 && (
              <p className="mt-1 text-xs text-graphite">
                {summary.invites} {summary.invites === 1 ? "is" : "are"} not on Bullet yet and will get a claim link.
                Bullet only contacts email addresses. You send the other links yourself.
              </p>
            )}
          </div>
          <ul className="divide-y divide-fog">
            {plan.map((p) => {
              const { row } = p;
              const position = payments.findIndex((x) => x.row.line === row.line);
              const payment = payments[position];
              return (
                <li key={row.line} className="py-2">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="min-w-0 truncate font-mono text-sm">
                      {row.handle || `Line ${row.line}`}
                      {p.check && p.check.handle !== handleKey(row.handle) && (
                        <span className="text-graphite"> {p.check.handle}</span>
                      )}
                    </p>
                    <p className="shrink-0 text-sm font-bold tracking-tight">
                      {row.stroops === undefined ? "" : row.amountText}
                    </p>
                  </div>
                  <div className="flex items-start justify-between gap-2">
                    <p className={`text-xs ${p.problem ? "text-red-600" : "text-graphite"}`}>
                      {p.problem
                        ? `Line ${row.line}. ${p.problem}`
                        : !payment && p.note
                          ? p.payable
                            ? `${p.note} Will be paid again.`
                            : `${p.note} Left out.`
                          : p.check?.status === "invite"
                            ? "Not on Bullet yet"
                            : "Registered"}
                    </p>
                    {payment && <StatusChip status={payment.status} record={payment.record} />}
                    {!started && p.canInclude && (
                      <button
                        onClick={() => {
                          const next = new Set(included);
                          if (!next.delete(row.line)) next.add(row.line);
                          setIncluded(next);
                        }}
                        disabled={running}
                        aria-label={`${p.payable ? "Leave out" : "Pay again"} ${row.handle}, line ${row.line}`}
                        className={`${SMALL} shrink-0`}
                      >
                        {p.payable ? "Leave out" : "Pay again"}
                      </button>
                    )}
                  </div>
                  {payment && (
                    <PaymentActions
                      record={payment.record}
                      status={payment.status}
                      error={payment.error}
                      disabled={running || (payment.status === "failed" && paused)}
                      onAct={(r, action) => act(r, action, sender)}
                      onRetry={{ name: row.handle, run: () => pay(payments, [position]) }}
                    />
                  )}
                </li>
              );
            })}
          </ul>

          {tooManyInvites && (
            <p role="alert" className="text-sm text-red-600">
              A round can hold up to {MAX_INVITES} people who are not on Bullet yet. This one has {summary.invites}.
              Remove {summary.invites - MAX_INVITES} and check again.
            </p>
          )}
          {short && (
            <p role="alert" className="text-sm text-red-600">
              {shortMessage(balance)}
            </p>
          )}

          <div aria-live="polite" className="font-mono text-xs text-graphite">
            {started &&
              (current >= 0
                ? `Paying ${current + 1} of ${payments.length}: ${payments[current].row.handle}`
                : `${payments.filter((p) => p.status === "sent").length} of ${payments.length} sent.${
                    waiting.length > 0 && !running
                      ? ` ${waiting.length} not sent.${paused ? " Check the unconfirmed payment to continue." : ""}`
                      : ""
                  }`)}
          </div>

          {!started &&
            !tooManyInvites &&
            (gate.state !== "ready" ? (
              gate.state === "checking" ? null : (
                <FreighterGate state={gate.state} />
              )
            ) : (
              <button
                onClick={() => {
                  const list = plan.flatMap((p): RoundPayment[] =>
                    p.payable && p.check ? [{ row: p.row, check: p.check, status: "pending" }] : []
                  );
                  pay(list, list.map((_, i) => i));
                }}
                disabled={running || !loaded || summary.payable === 0 || short}
                className={PRIMARY}
              >
                {summary.payable === 0
                  ? "Nothing to pay"
                  : `Send round. ${summary.payable} payment${summary.payable === 1 ? "" : "s"}`}
              </button>
            ))}

          {running && current >= 0 && (
            <button
              onClick={() => {
                stop.current = true;
                setStopping(true);
              }}
              disabled={stopping}
              className={SECONDARY}
            >
              {stopping ? "Stopping after this payment" : "Stop"}
            </button>
          )}
          {started && !running && waiting.length > 0 && (
            <button
              onClick={() => pay(payments, waiting)}
              disabled={paused}
              className={PRIMARY}
            >
              Send the remaining {waiting.length}
            </button>
          )}

          {started && !running && (
            <ExportButton
              rows={() =>
                plan.map((p) => {
                  const payment = payments.find((x) => x.row.line === p.row.line);
                  return {
                    line: p.row.line,
                    handle: p.row.handle,
                    amount: p.row.amountText,
                    token: token.label,
                    status: payment?.status ?? (p.problem ? "blocked" : "left out"),
                    txHash: payment?.record?.tx?.hash,
                    error: payment ? payment.error : (p.problem ?? p.note),
                    claimLink: csvLink(payment?.record),
                  };
                })
              }
            />
          )}
        </section>
      )}

      {gate.state === "ready" && !running && <LobstrDisconnect />}
    </>
  );
}
