"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { FreighterGate, useFreighterGate } from "@/components/FreighterGate";
import { deriveStealthDigest } from "@/lib/stealth";
import { recoverPoolNotes } from "@/lib/pool_recover";
import { depositExistingNote, withdrawNote } from "@/lib/pool_ops";
import { postActivity } from "@/lib/api";
import { poolFund } from "@/lib/pool_fund";
import { settleWithdrawError, WITHDRAW_LANDED } from "@/lib/pool_withdraw";
import { reconcilePool } from "@/lib/pool_reconcile";
import { realReconcileDeps, watchPool } from "@/lib/pool_send_deps";
import { TxOutcomeUnknown } from "@/lib/tx_submit";
import { fetchNotes, postNote, type BulletKeys } from "@/lib/notes";
import { balanceByToken, listNotes, updateNote, type StoredNote } from "@/lib/pool_wallet";

const PASSPHRASE =
  process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015";
const DECIMALS = 10_000_000n;
const TOKENS = [
  { id: 1, label: "XLM" },
  { id: 0, label: "USDC" },
  { id: 2, label: "USDT" },
];
const labelFor = (id: number) => TOKENS.find((t) => t.id === id)?.label ?? `token ${id}`;

function toStroops(input: string): bigint | null {
  const m = input.trim().match(/^(\d+)(?:\.(\d{1,7}))?$/);
  if (!m) return null;
  const places = DECIMALS.toString().length - 1;
  const v = BigInt(m[1]) * DECIMALS + BigInt((m[2] ?? "").padEnd(places, "0") || "0");
  return v > 0n ? v : null;
}

function fmt(v: bigint): string {
  const places = DECIMALS.toString().length - 1;
  const whole = v / DECIMALS;
  const frac = (v % DECIMALS).toString().padStart(places, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

export default function PoolWallet() {
  const gate = useFreighterGate();
  const [address, setAddress] = useState("");
  const [keys, setKeys] = useState<BulletKeys | null>(null);
  const [notes, setNotes] = useState<StoredNote[]>([]);
  const [busy, setBusy] = useState("");
  const [funding, setFunding] = useState(false);
  const [withdrawingSecret, setWithdrawingSecret] = useState("");
  const [error, setError] = useState("");

  const [tokenId, setTokenId] = useState(1);
  const [amount, setAmount] = useState("");

  const [panel, setPanel] = useState<"add" | "withdraw" | null>(null);

  const refresh = useCallback((addr: string) => setNotes(listNotes(addr)), []);

  // Background reconciliation: promotes arriving funds to ready and retries
  // undelivered payments without a manual refresh.
  const stopWatch = useRef<(() => void) | null>(null);
  const startWatch = useCallback(
    (addr: string) => {
      stopWatch.current?.();
      stopWatch.current = watchPool(addr, () => refresh(addr));
    },
    [refresh]
  );
  useEffect(() => () => stopWatch.current?.(), []);

  const signTx = useCallback(async (xdr: string) => {
    const { freighterSignTransaction } = await import("@/lib/freighter");
    return freighterSignTransaction(xdr, PASSPHRASE);
  }, []);

  /** Import pool notes addressed to this wallet's bullet key (delivered by
   *  others, or this user's own backups of added and change funds) and
   *  reconcile status with the chain. Idempotent, safe on every unlock, and
   *  works with empty localStorage. */
  const importDelivered = useCallback(async (k: BulletKeys, addr: string) => {
    const { isSpent, getPathIndices } = realReconcileDeps(addr);
    const r = await recoverPoolNotes(addr, {
      isSpent,
      getPathIndices,
      fetchPayloads: async () => (await fetchNotes(k)).map((n) => n.payload),
    });
    refresh(addr);
    return r.added;
  }, [refresh]);

  async function unlock() {
    setError("");
    try {
      const { freighterRequestAccess, freighterSignMessage } = await import("@/lib/freighter");
      const { signatureToHex, KEY_DOMAIN_MESSAGE } = await import("@/lib/register");
      const { deriveBulletKeys } = await import("@/lib/notes");
      const { address: addr } = await freighterRequestAccess();
      const signed = await freighterSignMessage(KEY_DOMAIN_MESSAGE, addr);
      const k = deriveBulletKeys(signatureToHex(signed));
      setAddress(addr);
      setKeys(k);
      refresh(addr);
      importDelivered(k, addr)
        .catch(() => {})
        .finally(() => startWatch(addr));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function doFund() {
    if (!keys) return;
    const stroops = toStroops(amount);
    if (!stroops) return void setError("Enter an amount.");
    setError("");
    setFunding(true);
    setBusy("Adding funds");
    try {
      // The note is saved and backed up before the deposit; a failed deposit
      // marks it failed, an unconfirmed one stays pending until the chain says.
      const { txHash: fundTx } = await poolFund(
        address,
        {
          amount: stroops,
          tokenId,
          ownerDigest: deriveStealthDigest(keys.pubKeyHex).recipientDigest,
          ownerPubKeyHex: keys.pubKeyHex,
        },
        {
          postNote,
          deposit: (n) => depositExistingNote(address, n, signTx, setBusy),
        }
      );
      postActivity({ type: "fund", amount: Number(stroops), tokenId, txHash: fundTx });
      setAmount("");
      setPanel(null);
    } catch (e) {
      setError(
        e instanceof TxOutcomeUnknown
          ? "The network has not confirmed this deposit yet. It shows as arriving until it does."
          : e instanceof Error
          ? e.message
          : String(e)
      );
    } finally {
      refresh(address);
      startWatch(address);
      setFunding(false);
      setBusy("");
    }
  }

  /** Import deliveries and backups, then reconcile with the chain: arriving
   *  funds the indexer has placed become ready, undelivered payments retry. */
  async function syncPending() {
    setError("");
    setBusy("Checking");
    try {
      if (keys) await importDelivered(keys, address);
      await reconcilePool(address, realReconcileDeps(address));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      refresh(address);
      setBusy("");
    }
  }

  async function doWithdraw(s: StoredNote) {
    setError("");
    setWithdrawingSecret(s.note.secret);
    setBusy("Preparing");
    try {
      const txHash = await withdrawNote(address, s.note, address, signTx, setBusy);
      updateNote(address, s.note.secret, { status: "spent", spentTx: txHash });
      postActivity({ type: "withdraw", amount: Number(s.note.value), tokenId: s.note.tokenId, txHash });
    } catch (e) {
      setError(await settleWithdrawError(address, s.note, e, realReconcileDeps(address).isSpent));
    } finally {
      refresh(address);
      setWithdrawingSecret("");
      setBusy("");
    }
  }

  useEffect(() => {
    if (gate.state === "ready" && address) refresh(address);
  }, [gate.state, address, refresh]);

  if (!address) {
    return (
      <div className="space-y-4">
        <FreighterGate
          state={gate.state}
          heading="Open your private balance"
          verb="Open"
          onConnected={unlock}
        />
        {error && (
          <div className="break-words rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700">
            {error}
          </div>
        )}
      </div>
    );
  }

  const balances = balanceByToken(address);
  const entries = Object.entries(balances);
  const live = notes.filter(
    (n) => n.status === "pending" || n.status === "ready" || n.status === "sending"
  );
  const ready = live.filter((n) => n.status === "ready");
  const pill =
    "rounded-full px-5 py-2.5 text-sm font-semibold transition-colors disabled:opacity-50";
  const toggle = (p: "add" | "withdraw") => setPanel(panel === p ? null : p);

  return (
    <div className="space-y-4">
      <section className="space-y-5 rounded-2xl border border-fog bg-white p-5">
        {entries.length === 0 ? (
          <p className="text-4xl font-bold tracking-tight">0</p>
        ) : (
          <ul className="space-y-1">
            {entries.map(([id, v]) => (
              <li key={id} className="text-4xl font-bold tracking-tight">
                {fmt(v)}{" "}
                <span className="text-lg font-medium">{labelFor(Number(id))}</span>
              </li>
            ))}
          </ul>
        )}
        <div className="flex gap-2">
          <button
            onClick={() => toggle("add")}
            aria-pressed={panel === "add"}
            className={`${pill} flex-1 ${panel === "add" ? "bg-ink text-paper" : "border border-ink text-ink hover:bg-paper"}`}
          >
            Add funds
          </button>
          <button
            onClick={() => toggle("withdraw")}
            aria-pressed={panel === "withdraw"}
            className={`${pill} flex-1 ${panel === "withdraw" ? "bg-ink text-paper" : "border border-ink text-ink hover:bg-paper"}`}
          >
            Withdraw
          </button>
        </div>
      </section>

      {panel === "add" && (
        <section className="space-y-3 rounded-2xl border border-fog bg-white p-5">
          <div className="flex gap-2">
            <select
              value={tokenId}
              onChange={(e) => setTokenId(Number(e.target.value))}
              aria-label="Asset"
              className="rounded-xl border border-fog bg-paper px-3 py-2 text-sm"
            >
              {TOKENS.map((t) => (
                <option key={t.id} value={t.id}>{t.label}</option>
              ))}
            </select>
            <input
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              inputMode="decimal"
              placeholder="0.00"
              aria-label="Amount"
              className="w-full rounded-xl border border-fog bg-paper px-3 py-2 font-mono"
            />
          </div>
          <p className="px-1 text-xs text-graphite">
            Use an amount different from what you plan to send.
          </p>
          <button
            onClick={doFund}
            disabled={!!busy}
            className="w-full rounded-full bg-ink px-4 py-3 font-semibold text-paper transition-colors hover:bg-ink/85 disabled:opacity-50"
          >
            {(funding && busy) || "Add funds"}
          </button>
        </section>
      )}

      {panel === "withdraw" && (
        <section className="space-y-3 rounded-2xl border border-fog bg-white p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-medium">Funds</h2>
            <button
              onClick={syncPending}
              disabled={!!busy}
              className="rounded-full border border-fog px-3 py-1 text-xs hover:border-ink disabled:opacity-50"
            >
              Refresh
            </button>
          </div>
          {live.length === 0 ? (
            <p className="text-sm">Nothing to withdraw.</p>
          ) : (
            <ul className="space-y-2">
              {live.map((s) => (
                <li
                  key={s.note.secret}
                  className="space-y-2 rounded-xl border border-fog px-3 py-2"
                >
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="text-sm font-bold tracking-tight">
                        {fmt(s.note.value)} {labelFor(s.note.tokenId)}
                      </p>
                      <p className="text-xs text-graphite">
                        {s.status === "pending" ? "Arriving" : s.status === "sending" ? "Sending" : "Ready"}
                      </p>
                    </div>
                    <button
                      onClick={() => doWithdraw(s)}
                      disabled={!!busy || s.status !== "ready"}
                      className="rounded-full bg-ink px-3 py-1.5 text-sm font-semibold text-paper hover:bg-ink/85 disabled:opacity-50"
                    >
                      Withdraw
                    </button>
                  </div>
                  {withdrawingSecret === s.note.secret && busy && (
                    <p role="status" className="font-mono text-xs text-graphite">{busy}&hellip;</p>
                  )}
                </li>
              ))}
            </ul>
          )}
          {ready.length === 0 && live.length > 0 && (
            <p className="text-xs text-graphite">Arriving funds can be withdrawn once ready.</p>
          )}
        </section>
      )}

      {error && (
        <p
          role={error === WITHDRAW_LANDED ? "status" : "alert"}
          className={`rounded-xl border px-4 py-3 text-sm ${
            error === WITHDRAW_LANDED
              ? "border-fog bg-white text-ink"
              : "border-red-300 bg-red-50 text-red-700"
          }`}
        >
          {error}
        </p>
      )}

      <section className="space-y-3 rounded-2xl border border-fog bg-white p-5">
        <h2 className="text-sm font-medium">How it works</h2>
        <ol className="space-y-3">
          {[
            ["Add funds", "Moving money in is public: your address and the amount show on-chain."],
            ["Send", "Payments inside the private balance don't show the amount."],
            ["Withdraw", "Moving money out is public again."],
          ].map(([t, d], i) => (
            <li key={t} className="flex gap-3">
              <span className="font-mono text-sm text-graphite">{i + 1}</span>
              <div>
                <p className="text-sm font-medium">{t}</p>
                <p className="text-xs text-graphite">{d}</p>
              </div>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
