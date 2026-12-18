"use client";

import { useCallback, useEffect, useState } from "react";
import { FreighterGate, useFreighterGate } from "@/components/FreighterGate";
import { deriveStealthDigest } from "@/lib/stealth";
import { leafIndexFromPathIndices, noteCommitment, noteNullifier } from "@/lib/pool_note";
import { isNullifierUsed } from "@/lib/nullifier";
import { recoverPoolNotes, selfNotePayload } from "@/lib/pool_recover";
import { depositExistingNote, newNote, withdrawNote } from "@/lib/pool_ops";
import { fetchPath, frHex } from "@/lib/pool_path";
import { fetchNotes, postNote, type BulletKeys } from "@/lib/notes";
import {
  addNote,
  balanceByToken,
  listNotes,
  updateNote,
  type StoredNote,
} from "@/lib/pool_wallet";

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
  const [error, setError] = useState("");

  const [tokenId, setTokenId] = useState(1);
  const [amount, setAmount] = useState("");

  const [panel, setPanel] = useState<"add" | "withdraw" | null>(null);

  const refresh = useCallback((addr: string) => setNotes(listNotes(addr)), []);

  const signTx = useCallback(async (xdr: string) => {
    const { freighterSignTransaction } = await import("@/lib/freighter");
    return freighterSignTransaction(xdr, PASSPHRASE);
  }, []);

  /** Import pool notes addressed to this wallet's bullet key (delivered by
   *  others, or this user's own backups of added and change funds) and
   *  reconcile status with the chain. Idempotent, safe on every unlock, and
   *  works with empty localStorage. */
  const importDelivered = useCallback(async (k: BulletKeys, addr: string) => {
    const r = await recoverPoolNotes(addr, {
      fetchPayloads: async () => (await fetchNotes(k)).map((n) => n.payload),
      isSpent: (n) => isNullifierUsed(addr, frHex(noteNullifier(n))),
      getPathIndices: async (c) => (await fetchPath(c))?.pathIndices ?? null,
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
      importDelivered(k, addr).catch(() => {});
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function doFund() {
    if (!keys) return;
    const stroops = toStroops(amount);
    if (!stroops) return void setError("Enter an amount.");
    setError("");
    setBusy("Adding funds");
    try {
      const ownerDigest = deriveStealthDigest(keys.pubKeyHex).recipientDigest;
      const n = newNote(ownerDigest, stroops, tokenId);
      // Persist the secret BEFORE the on-chain deposit: a crash in between must
      // not strand the funds. It shows as pending until the deposit lands.
      addNote(address, { note: n, status: "pending", createdAt: new Date().toISOString() });
      refresh(address);
      // Back the note up to the registry, encrypted to your own key, so it
      // survives clearing the browser. Done before any money moves.
      await postNote(selfNotePayload(n), keys.pubKeyHex);
      const txHash = await depositExistingNote(address, n, signTx, setBusy);
      updateNote(address, n.secret, { fundedTx: txHash });
      refresh(address);
      setAmount("");
      setPanel(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  /** Flip any pending note the indexer has now placed to ready, recording its
   *  leaf index. */
  async function syncPending() {
    setBusy("Checking");
    try {
      if (keys) await importDelivered(keys, address);
      for (const s of listNotes(address)) {
        if (s.status !== "pending") continue;
        const path = await fetchPath(noteCommitment(s.note));
        if (path) {
          updateNote(address, s.note.secret, {
            status: "ready",
            leafIndex: leafIndexFromPathIndices(path.pathIndices),
          });
        }
      }
      refresh(address);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  async function doWithdraw(s: StoredNote) {
    setError("");
    setBusy("Withdrawing");
    try {
      const txHash = await withdrawNote(address, s.note, address, signTx, setBusy);
      updateNote(address, s.note.secret, { status: "spent", spentTx: txHash });
      refresh(address);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  useEffect(() => {
    if (gate.state === "ready" && address) refresh(address);
  }, [gate.state, address, refresh]);

  if (!address) {
    return (
      <FreighterGate
        state={gate.state}
        heading="Open your private balance"
        label={gate.state === "needs-connect" ? "Connect and open" : "Open with Freighter"}
        busyLabel="Waiting for Freighter…"
        onClick={unlock}
        busy={false}
      />
    );
  }

  const balances = balanceByToken(address);
  const entries = Object.entries(balances);
  const live = notes.filter((n) => n.status !== "spent");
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
            {busy || "Add funds"}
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
                  className="flex items-center justify-between rounded-xl border border-fog px-3 py-2"
                >
                  <div>
                    <p className="text-sm font-bold tracking-tight">
                      {fmt(s.note.value)} {labelFor(s.note.tokenId)}
                    </p>
                    <p className="text-xs text-graphite">
                      {s.status === "pending" ? "Arriving" : "Ready"}
                    </p>
                  </div>
                  <button
                    onClick={() => doWithdraw(s)}
                    disabled={!!busy || s.status !== "ready"}
                    className="rounded-full bg-ink px-3 py-1.5 text-sm font-semibold text-paper hover:bg-ink/85 disabled:opacity-50"
                  >
                    {busy === "Withdrawing" ? "Withdrawing" : "Withdraw"}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {ready.length === 0 && live.length > 0 && (
            <p className="text-xs text-graphite">Arriving funds can be withdrawn once ready.</p>
          )}
        </section>
      )}

      <section className="space-y-3 rounded-2xl border border-fog bg-white p-5">
        <h2 className="text-sm font-medium">How it works</h2>
        <ol className="space-y-3">
          {[
            ["Add funds", "Moving money in is public: your address and the amount show on-chain."],
            ["Send", "Payments inside the private balance show no amount and no recipient."],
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

      {error && (
        <p className="rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </p>
      )}
    </div>
  );
}
