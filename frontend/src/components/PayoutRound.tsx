"use client";

import { useRef, useState } from "react";
import { TOKENS, formatUnits } from "@/lib/amount";
import {
  MAX_ROWS,
  checkHandles,
  handleKey,
  parseRound,
  sendRound,
  summarize,
  type HandleCheck,
  type RoundPayment,
  type RoundRow,
} from "@/lib/payout_round";
import {
  CheckIcon,
  ExternalLinkIcon,
  LoaderIcon,
  RefreshIcon,
} from "@/components/icons";
import {
  FreighterGate,
  useFreighterGate,
} from "@/components/FreighterGate";

const RESOLVER_URL = process.env.NEXT_PUBLIC_RESOLVER_URL ?? "http://localhost:3001";
const CONTRACT_ID = process.env.NEXT_PUBLIC_CONTRACT_ID ?? "";
const MAX_FILE_BYTES = 100_000;

async function resolve(handle: string) {
  const res = await fetch(`${RESOLVER_URL}/resolve?q=${encodeURIComponent(handle)}`);
  return { status: res.status, body: await res.json() };
}

function getFrontendUrl() {
  return process.env.NEXT_PUBLIC_FRONTEND_URL ?? "https://sendbullet.xyz";
}

function StatusChip({ payment, onRetry }: { payment: RoundPayment; onRetry?: () => void }) {
  if (payment.status === "pending") {
    return <span className="text-xs text-graphite">Pending</span>;
  }
  if (payment.status === "sending") {
    return (
      <span className="flex items-center gap-1 text-xs text-graphite">
        <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
        Sending
      </span>
    );
  }
  if (payment.status === "sent") {
    return (
      <span className="flex items-center gap-1 text-xs text-signal">
        <CheckIcon className="h-3.5 w-3.5" />
        Sent
        {payment.txHash && (
          <a
            href={`https://stellar.expert/explorer/testnet/tx/${payment.txHash}`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-0.5 font-mono hover:underline"
          >
            {payment.txHash.slice(0, 8)}
            <ExternalLinkIcon className="h-3 w-3" />
          </a>
        )}
      </span>
    );
  }
  // failed
  return (
    <span className="flex flex-col gap-0.5">
      <span className="text-xs text-red-600">
        {payment.error ?? "Failed"}
      </span>
      {onRetry && (
        <button
          onClick={onRetry}
          className="flex w-fit items-center gap-1 rounded-full border border-fog px-2 py-0.5 text-xs font-medium text-graphite transition-colors hover:border-graphite hover:text-ink"
        >
          <RefreshIcon className="h-3 w-3" />
          Retry
        </button>
      )}
    </span>
  );
}

function exportCsv(payments: RoundPayment[], tokenLabel: string) {
  const rows = [
    ["handle", "amount", "token", "status", "txHash"].join(","),
    ...payments.map((p) =>
      [
        p.row.handle,
        p.row.amountText,
        tokenLabel,
        p.status,
        p.txHash ?? "",
      ].join(",")
    ),
  ].join("\n");
  const blob = new Blob([rows], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "payout-round.csv";
  a.click();
  URL.revokeObjectURL(url);
}

export default function PayoutRound() {
  const [text, setText] = useState("");
  const [tokenId, setTokenId] = useState(TOKENS[0].id);
  const [result, setResult] = useState<{ rows: RoundRow[]; checks: Map<string, HandleCheck> }>();
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [payments, setPayments] = useState<RoundPayment[]>([]);
  const [executing, setExecuting] = useState(false);
  const [executeDone, setExecuteDone] = useState(false);
  const cache = useRef(new Map<string, HandleCheck>());
  const run = useRef<AbortController>(undefined);
  const token = TOKENS.find((t) => t.id === tokenId) ?? TOKENS[0];
  const gate = useFreighterGate();

  // Results describe one version of the list. Any edit drops them.
  function edit(change: () => void) {
    run.current?.abort();
    change();
    setResult(undefined);
    setProgress("");
    setError("");
    setPayments([]);
    setExecuting(false);
    setExecuteDone(false);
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
    setPayments([]);
    setExecuting(false);
    setExecuteDone(false);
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

  async function execute() {
    if (!result) return;
    setError("");
    setExecuting(true);
    setExecuteDone(false);

    // Acquire Freighter access and sign callback up front.
    let senderAddress: string;
    let signTx: (xdr: string) => Promise<string>;
    try {
      const { freighterRequestAccess, freighterSignTransaction } = await import("@/lib/freighter");
      const { address } = await freighterRequestAccess();
      senderAddress = address;
      const passphrase =
        process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015";
      signTx = (xdr) => freighterSignTransaction(xdr, passphrase);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setExecuting(false);
      return;
    }

    async function sendOne(row: RoundRow, check: HandleCheck): Promise<{ txHash: string }> {
      const { deriveStealthDigest } = await import("@/lib/stealth");
      const { computeCommitment } = await import("@/lib/commitment");
      const { depositNote } = await import("@/lib/deposit");
      const { encodeClaimLink } = await import("@/lib/claim_link");
      const { postNote } = await import("@/lib/notes");
      const { postActivity, apiFetch } = await import("@/lib/api");
      const amount = row.stroops!;

      if (check.status === "registered") {
        // Need the recipient's Bullet pubkey for stealth digest.
        const resolveRes = await fetch(
          `${RESOLVER_URL}/resolve?q=${encodeURIComponent(row.handle)}`
        );
        const resolveBody = await resolveRes.json();
        const zeekPayPubKey: string | undefined = resolveBody.zeekPayPubKey;

        let recipientDigestDec: string;
        let ephemeralPubHex: string | undefined;
        if (zeekPayPubKey) {
          const { recipientDigest, ephemeralPubHex: eph } = deriveStealthDigest(zeekPayPubKey);
          recipientDigestDec = recipientDigest;
          ephemeralPubHex = eph;
        } else {
          // Fallback: use Stellar address hash.
          const { computeRecipientDigest } = await import("@/lib/recipient");
          recipientDigestDec = (
            await computeRecipientDigest(resolveBody.stellarAddress)
          ).toString();
        }

        const secretBytes = new Uint8Array(32);
        crypto.getRandomValues(secretBytes);
        secretBytes[0] = 0;
        const secret = Array.from(secretBytes)
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
        const secretBigInt = BigInt("0x" + secret);

        const commitment = computeCommitment(
          secretBigInt.toString(),
          recipientDigestDec,
          amount.toString(),
          String(token.id)
        );
        const commitmentBigInt = BigInt(commitment);

        const txHash = await depositNote(
          senderAddress,
          commitmentBigInt,
          amount,
          signTx,
          token.id
        );

        const payload = {
          secret,
          recipientDigest: recipientDigestDec,
          amount: Number(amount),
          tokenId: token.id,
          contractId: CONTRACT_ID,
          network: "testnet" as const,
          recipientHandle: row.handle,
          ...(ephemeralPubHex ? { ephemeralPubkey: ephemeralPubHex } : {}),
        };

        if (zeekPayPubKey) {
          try {
            await postNote(payload, zeekPayPubKey);
          } catch {
            // Best-effort inbox delivery.
          }
        }

        postActivity({ type: "send", amount: Number(amount), tokenId: token.id, txHash, handle: row.handle });
        window.dispatchEvent(new Event("bullet:send-complete"));
        return { txHash };
      } else {
        // Invite path.
        const prepRes = await apiFetch("/invite/prepare", { method: "POST", body: "{}" });
        if (!prepRes.ok) {
          const err = (await prepRes.json().catch(() => ({}))) as { detail?: string };
          throw new Error(`Invite setup failed: ${err.detail ?? prepRes.status}`);
        }
        const { custodyStellarAddress, custodySecret } = (await prepRes.json()) as {
          custodyStellarAddress: string;
          custodySecret: string;
        };

        const { computeRecipientDigest } = await import("@/lib/recipient");
        const recipientDigest = await computeRecipientDigest(custodyStellarAddress);

        const secretBytes = new Uint8Array(32);
        crypto.getRandomValues(secretBytes);
        secretBytes[0] = 0;
        const secret = Array.from(secretBytes)
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
        const secretBigInt = BigInt("0x" + secret);

        const commitment = computeCommitment(
          secretBigInt.toString(),
          recipientDigest.toString(),
          amount.toString(),
          String(token.id)
        );
        const commitmentBigInt = BigInt(commitment);

        const txHash = await depositNote(
          senderAddress,
          commitmentBigInt,
          amount,
          signTx,
          token.id
        );

        const payload = {
          secret,
          recipientDigest: recipientDigest.toString(),
          amount: Number(amount),
          tokenId: token.id,
          contractId: CONTRACT_ID,
          network: "testnet" as const,
          recipientHandle: row.handle,
        };

        encodeClaimLink(payload, getFrontendUrl());

        const commitInv = await apiFetch("/invite/commit", {
          method: "POST",
          body: JSON.stringify({
            handle: row.handle,
            amount: Number(amount),
            claimPayload: payload,
            custodyStellarAddress,
            custodySecret,
            expiresInDays: 30,
          }),
        });
        if (!commitInv.ok) {
          const err = (await commitInv.json().catch(() => ({}))) as { detail?: string };
          console.warn("invite_record failed", err);
        }

        postActivity({ type: "send", amount: Number(amount), tokenId: token.id, txHash, handle: row.handle });
        window.dispatchEvent(new Event("bullet:send-complete"));
        return { txHash };
      }
    }

    try {
      const final = await sendRound(result.rows, result.checks, {
        sendOne,
        onProgress: (p) => setPayments(p),
      });
      setPayments(final);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setExecuting(false);
      setExecuteDone(true);
    }
  }

  async function retryOne(index: number) {
    if (!result || executing) return;
    const payment = payments[index];
    if (!payment || payment.status !== "failed") return;

    setExecuting(true);
    const { freighterRequestAccess, freighterSignTransaction } = await import("@/lib/freighter");
    let senderAddress: string;
    let signTx: (xdr: string) => Promise<string>;
    try {
      const { address } = await freighterRequestAccess();
      senderAddress = address;
      const passphrase =
        process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015";
      signTx = (xdr) => freighterSignTransaction(xdr, passphrase);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setExecuting(false);
      return;
    }

    const updated = [...payments];
    updated[index] = { ...updated[index], status: "sending", error: undefined };
    setPayments(updated);

    try {
      const { deriveStealthDigest } = await import("@/lib/stealth");
      const { computeCommitment } = await import("@/lib/commitment");
      const { depositNote } = await import("@/lib/deposit");
      const { encodeClaimLink } = await import("@/lib/claim_link");
      const { postNote } = await import("@/lib/notes");
      const { postActivity, apiFetch } = await import("@/lib/api");
      const row = payment.row;
      const check = payment.check;
      const amount = row.stroops!;

      let txHash: string;
      if (check.status === "registered") {
        const resolveRes = await fetch(
          `${RESOLVER_URL}/resolve?q=${encodeURIComponent(row.handle)}`
        );
        const resolveBody = await resolveRes.json();
        const zeekPayPubKey: string | undefined = resolveBody.zeekPayPubKey;

        let recipientDigestDec: string;
        let ephemeralPubHex: string | undefined;
        if (zeekPayPubKey) {
          const { recipientDigest, ephemeralPubHex: eph } = deriveStealthDigest(zeekPayPubKey);
          recipientDigestDec = recipientDigest;
          ephemeralPubHex = eph;
        } else {
          const { computeRecipientDigest } = await import("@/lib/recipient");
          recipientDigestDec = (
            await computeRecipientDigest(resolveBody.stellarAddress)
          ).toString();
        }

        const secretBytes = new Uint8Array(32);
        crypto.getRandomValues(secretBytes);
        secretBytes[0] = 0;
        const secret = Array.from(secretBytes)
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
        const secretBigInt = BigInt("0x" + secret);

        const commitment = computeCommitment(
          secretBigInt.toString(),
          recipientDigestDec,
          amount.toString(),
          String(token.id)
        );

        txHash = await depositNote(
          senderAddress,
          BigInt(commitment),
          amount,
          signTx,
          token.id
        );

        const payload = {
          secret,
          recipientDigest: recipientDigestDec,
          amount: Number(amount),
          tokenId: token.id,
          contractId: CONTRACT_ID,
          network: "testnet" as const,
          recipientHandle: row.handle,
          ...(ephemeralPubHex ? { ephemeralPubkey: ephemeralPubHex } : {}),
        };
        if (zeekPayPubKey) {
          try { await postNote(payload, zeekPayPubKey); } catch { /* best-effort */ }
        }
        postActivity({ type: "send", amount: Number(amount), tokenId: token.id, txHash, handle: row.handle });
        window.dispatchEvent(new Event("bullet:send-complete"));
      } else {
        const prepRes = await apiFetch("/invite/prepare", { method: "POST", body: "{}" });
        if (!prepRes.ok) {
          const err = (await prepRes.json().catch(() => ({}))) as { detail?: string };
          throw new Error(`Invite setup failed: ${err.detail ?? prepRes.status}`);
        }
        const { custodyStellarAddress, custodySecret } = (await prepRes.json()) as {
          custodyStellarAddress: string;
          custodySecret: string;
        };
        const { computeRecipientDigest } = await import("@/lib/recipient");
        const recipientDigest = await computeRecipientDigest(custodyStellarAddress);

        const secretBytes = new Uint8Array(32);
        crypto.getRandomValues(secretBytes);
        secretBytes[0] = 0;
        const secret = Array.from(secretBytes)
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
        const secretBigInt = BigInt("0x" + secret);

        const commitment = computeCommitment(
          secretBigInt.toString(),
          recipientDigest.toString(),
          amount.toString(),
          String(token.id)
        );

        txHash = await depositNote(
          senderAddress,
          BigInt(commitment),
          amount,
          signTx,
          token.id
        );

        const payload = {
          secret,
          recipientDigest: recipientDigest.toString(),
          amount: Number(amount),
          tokenId: token.id,
          contractId: CONTRACT_ID,
          network: "testnet" as const,
          recipientHandle: row.handle,
        };
        encodeClaimLink(payload, getFrontendUrl());

        const commitInv = await apiFetch("/invite/commit", {
          method: "POST",
          body: JSON.stringify({
            handle: row.handle,
            amount: Number(amount),
            claimPayload: payload,
            custodyStellarAddress,
            custodySecret,
            expiresInDays: 30,
          }),
        });
        if (!commitInv.ok) {
          const err = (await commitInv.json().catch(() => ({}))) as { detail?: string };
          console.warn("invite_record failed", err);
        }
        postActivity({ type: "send", amount: Number(amount), tokenId: token.id, txHash, handle: row.handle });
        window.dispatchEvent(new Event("bullet:send-complete"));
      }

      updated[index] = { ...updated[index], status: "sent", txHash, error: undefined };
      setPayments([...updated]);
    } catch (e) {
      updated[index] = {
        ...updated[index],
        status: "failed",
        error: e instanceof Error ? e.message : String(e),
      };
      setPayments([...updated]);
    } finally {
      setExecuting(false);
      setExecuteDone(true);
    }
  }

  const summary = result && summarize(result.rows, result.checks);
  const allSettled = payments.length > 0 && payments.every((p) => p.status === "sent" || p.status === "failed");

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
              const paymentIndex = payments.findIndex((p) => p.row.line === r.line);
              const payment = paymentIndex >= 0 ? payments[paymentIndex] : undefined;
              return (
                <li key={r.line} className="py-2">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="min-w-0 truncate font-mono text-sm">{r.handle || `Line ${r.line}`}</p>
                    <p className="shrink-0 text-sm font-bold tracking-tight">
                      {r.stroops === undefined ? "" : r.amountText}
                    </p>
                  </div>
                  <div className="flex items-start justify-between gap-2">
                    <p className={`text-xs ${problem ? "text-red-600" : "text-graphite"}`}>
                      {problem
                        ? `Line ${r.line}. ${problem}`
                        : check?.status === "invite"
                          ? "Not on Bullet yet. Would get a claim link."
                          : "Registered"}
                    </p>
                    {payment && (
                      <StatusChip
                        payment={payment}
                        onRetry={
                          payment.status === "failed" && !executing
                            ? () => retryOne(paymentIndex)
                            : undefined
                        }
                      />
                    )}
                  </div>
                </li>
              );
            })}
          </ul>

          {payments.length === 0 && (
            gate.state !== "ready" ? (
              gate.state === "checking" ? null : (
                <FreighterGate state={gate.state} onClick={gate.connect} busy={gate.connecting} />
              )
            ) : (
              <button
                onClick={execute}
                disabled={summary.payable === 0}
                className="w-full rounded-full bg-ink px-4 py-3 font-semibold text-paper transition-colors hover:bg-ink/85 disabled:opacity-50"
              >
                {summary.payable === 0
                  ? "No payable rows"
                  : `Send round. ${summary.payable} payment${summary.payable === 1 ? "" : "s"}`}
              </button>
            )
          )}

          {executing && payments.length > 0 && (
            <p className="font-mono text-xs text-graphite">
              {payments.filter((p) => p.status === "sent").length} of {payments.length} sent
            </p>
          )}

          {allSettled && (executeDone || !executing) && (
            <button
              onClick={() => exportCsv(payments, token.label)}
              className="w-full rounded-full border border-ink px-4 py-3 font-semibold text-ink transition-colors hover:bg-paper"
            >
              Export CSV
            </button>
          )}
        </section>
      )}
    </>
  );
}
