"use client";

import { useState } from "react";
import { ExternalLinkIcon, LoaderIcon, LogOutIcon, WalletIcon } from "@/components/icons";
import { freighterRequestAccess } from "@/lib/freighter";
import { lobstrAddress, lobstrConnect, lobstrDisconnect, lobstrEnabled } from "@/lib/lobstr";
import type { FreighterGateState } from "@/components/FreighterGate";

/** Fired after a connect attempt, so open gates re-check. */
export const WALLET_EVENT = "bullet:wallet";

const PILL =
  "flex w-full items-center justify-center gap-2 rounded-full bg-ink px-4 py-3 font-semibold text-paper transition-colors hover:bg-ink/85 disabled:opacity-50";

/** Add an entry here (passkey next) and every connect screen offers it. */
const WALLETS = [
  {
    id: "freighter",
    name: "Freighter",
    connect: async () => {
      void lobstrDisconnect();
      await freighterRequestAccess();
    },
  },
  { id: "lobstr", name: "LOBSTR", connect: lobstrConnect },
] as const;

/** The one connect screen. `onConnected` runs after the wallet approves. With a
 * `verb`, the connected wallet's button reads "Unlock with Freighter". */
export function ConnectWallet({
  state,
  verb,
  busy = false,
  onConnected,
}: {
  state: FreighterGateState;
  verb?: "Unlock" | "Open";
  busy?: boolean;
  onConnected?: () => unknown;
}) {
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  // Read only once the gate has checked, so server and client render alike.
  const current = state === "ready" ? (lobstrAddress() ? "lobstr" : "freighter") : null;

  async function run({ id, connect }: (typeof WALLETS)[number]) {
    setError("");
    setPending(id);
    try {
      await connect();
      await onConnected?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending("");
      window.dispatchEvent(new Event(WALLET_EVENT));
    }
  }

  return (
    <div className="space-y-2">
      {WALLETS.filter((w) => w.id !== "lobstr" || lobstrEnabled()).map((w) => {
        if (w.id === "freighter" && state === "not-installed")
          return (
            <a
              key={w.id}
              href="https://www.freighter.app"
              target="_blank"
              rel="noopener noreferrer"
              className={PILL}
            >
              <ExternalLinkIcon className="h-5 w-5" />
              Install Freighter
            </a>
          );
        const waiting = pending === w.id;
        return (
          <button key={w.id} onClick={() => run(w)} disabled={busy || !!pending} className={PILL}>
            {waiting ? <LoaderIcon className="h-5 w-5 animate-spin" /> : <WalletIcon className="h-5 w-5" />}
            {waiting
              ? "Waiting for your wallet…"
              : verb && current === w.id
                ? `${verb} with ${w.name}`
                : `Connect ${w.name}`}
          </button>
        );
      })}
      {error && (
        <p role="alert" className="break-words text-sm text-red-700">
          {error}
        </p>
      )}
      {/* Not while anything runs: its reload would cut that off. */}
      {state === "ready" && !busy && !pending && <LobstrDisconnect />}
    </div>
  );
}

/** A stored LOBSTR address skips the connect screen, so pages that go straight
 * to their form need a way out. The reload drops everything read for the old
 * wallet. Render it only once the gate has checked. */
export function LobstrDisconnect() {
  const [busy, setBusy] = useState(false);
  if (!busy && !lobstrAddress()) return null;
  return (
    <button
      type="button"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        await lobstrDisconnect();
        window.location.reload();
      }}
      className="mx-auto flex items-center gap-2 rounded-full border border-fog bg-white px-4 py-2 text-sm font-medium text-graphite transition-colors hover:border-graphite hover:text-ink disabled:opacity-50"
    >
      {/* The reload would kill a payment started while this waits. */}
      {busy && <span className="fixed inset-0 z-50" />}
      <LogOutIcon className="h-4 w-4" />
      Disconnect LOBSTR
    </button>
  );
}
