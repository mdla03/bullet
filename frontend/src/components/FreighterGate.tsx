"use client";

import { useCallback, useEffect, useState } from "react";
import { freighterAccessState, freighterRequestAccess } from "@/lib/freighter";
import { DISCONNECTED } from "@/lib/lobstr";
import { LoaderIcon, WalletIcon } from "@/components/icons";
import { ConnectWallet, WALLET_EVENT } from "@/components/ConnectWallet";

export type FreighterGateState = "checking" | "ready" | "needs-connect" | "not-installed";

/** Whether this site can use Freighter. Re-checks on focus and tab visibility,
 * so revoking access in Freighter or another tab shows up here. */
export function useFreighterGate() {
  const [state, setState] = useState<FreighterGateState>("checking");
  const recheck = useCallback(() => {
    freighterAccessState().then(setState);
  }, []);
  useEffect(() => {
    recheck();
    window.addEventListener("focus", recheck);
    window.addEventListener(WALLET_EVENT, recheck);
    document.addEventListener("visibilitychange", recheck);
    return () => {
      window.removeEventListener("focus", recheck);
      window.removeEventListener(WALLET_EVENT, recheck);
      document.removeEventListener("visibilitychange", recheck);
    };
  }, [recheck]);
  return { state };
}

/** Raw Freighter error for a site that lost its grant mid-flow. */
export const isFreighterAccessLost = (raw: string) => /not currently connected/i.test(raw);

/** The card shown in place of a wallet page until a wallet is usable. */
export function FreighterGate({
  heading = "Connect wallet",
  ...props
}: { heading?: string } & Parameters<typeof ConnectWallet>[0]) {
  return (
    <div className="space-y-4 rounded-2xl border border-fog bg-white p-6">
      <h2 className="text-xl font-bold tracking-tight">
        {props.state === "not-installed" ? "Freighter is not installed" : heading}
      </h2>
      <ConnectWallet {...props} />
    </div>
  );
}

/** Shown when signing fails because Freighter dropped this site mid-flow.
 * Asks for access again, then runs the action that failed. */
export function FreighterLostAccess({ onRetry }: { onRetry: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function reconnect() {
    setError("");
    setBusy(true);
    try {
      await freighterRequestAccess();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    } finally {
      setBusy(false);
    }
    onRetry();
  }
  return (
    <div className="space-y-3 rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700">
      <p>Your wallet lost access to this site.</p>
      {error && <p>{error}</p>}
      {error !== DISCONNECTED && (
        <button
          onClick={reconnect}
          disabled={busy}
          className="flex items-center gap-2 rounded-full bg-ink px-4 py-1.5 text-sm font-semibold text-paper transition-colors hover:bg-ink/85 disabled:opacity-50"
        >
          {busy ? <LoaderIcon className="h-4 w-4 animate-spin" /> : <WalletIcon className="h-4 w-4" />}
          {busy ? "Connecting…" : "Reconnect wallet"}
        </button>
      )}
    </div>
  );
}
