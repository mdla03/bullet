"use client";

import { useState } from "react";
import { LoaderIcon, WalletIcon } from "@/components/icons";
import { connectWallet, type SignMsg, type SignTx } from "@/lib/wallet_kit";

const PILL =
  "flex w-full items-center justify-center gap-2 rounded-full bg-ink px-4 py-3 font-semibold text-paper transition-colors hover:bg-ink/85 disabled:opacity-50";

export interface ConnectWalletProps {
  onConnect: (address: string, signTransaction: SignTx, signMessage?: SignMsg) => void;
  heading?: string;
}

export function ConnectWallet({
  onConnect,
  heading = "Connect wallet",
}: ConnectWalletProps) {
  const [busy, setBusy] = useState<"freighter" | "lobstr" | null>(null);
  const [error, setError] = useState("");

  async function connect(walletId: "freighter" | "lobstr") {
    setError("");
    setBusy(walletId);
    try {
      const { address, signTransaction, signMessage } = await connectWallet(walletId);
      onConnect(address, signTransaction, signMessage);
    } catch (e) {
      if (e instanceof Error) {
        // User dismissed the modal or cancelled the popup — silent failure.
        if (/cancel|reject|dismiss|user closed/i.test(e.message)) return;
        // Network mismatch.
        if (/network|passphrase|mismatch/i.test(e.message)) {
          setError("Wrong network. Switch your wallet to testnet and try again.");
          return;
        }
        // Extension not installed.
        if (/not installed|no freighter|freighter is not/i.test(e.message)) {
          setError("Freighter is not installed. Install it from freighter.app.");
          return;
        }
        setError(e.message);
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-4 rounded-2xl border border-fog bg-white p-6">
      <h2 className="text-xl font-bold tracking-tight">{heading}</h2>
      <div className="space-y-3">
        <button
          onClick={() => connect("freighter")}
          disabled={!!busy}
          className={PILL}
        >
          {busy === "freighter" ? (
            <LoaderIcon className="h-5 w-5 animate-spin" />
          ) : (
            <WalletIcon className="h-5 w-5" />
          )}
          {busy === "freighter" ? "Connecting…" : "Freighter"}
        </button>
        <button
          onClick={() => connect("lobstr")}
          disabled={!!busy}
          className={PILL}
        >
          {busy === "lobstr" ? (
            <LoaderIcon className="h-5 w-5 animate-spin" />
          ) : (
            <WalletIcon className="h-5 w-5" />
          )}
          {busy === "lobstr" ? "Connecting…" : "LOBSTR"}
        </button>
      </div>
      {error && (
        <p className="rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </p>
      )}
    </div>
  );
}
