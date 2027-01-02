"use client";

import { useState } from "react";
import { LoaderIcon } from "@/components/icons";
import { apiFetch } from "@/lib/api";

const BUTTON =
  "flex w-full items-center justify-center gap-2 rounded-full border border-ink bg-white px-5 py-3 font-semibold text-ink transition-colors hover:bg-paper disabled:opacity-50";

/** Passkey option on the register screen. Claiming and sending from a passkey
 * account are not built yet, so it is not offered on other connect screens and
 * stays off unless NEXT_PUBLIC_PASSKEY_ENABLED is set. */
export function PasskeyConnect({
  userId,
  userName,
  onLinked,
  onPending,
}: {
  userId: string;
  userName: string;
  onLinked: () => unknown;
  onPending: (pending: boolean) => void;
}) {
  const [pending, setPending] = useState<"" | "create" | "existing">("");
  const [error, setError] = useState("");
  if (process.env.NEXT_PUBLIC_PASSKEY_ENABLED !== "1") return null;

  async function run(mode: "create" | "existing") {
    setError("");
    setPending(mode);
    onPending(true);
    try {
      const { linkPasskeyWallet } = await import("@/lib/passkey_link");
      await linkPasskeyWallet({ mode, userId, userName }, apiFetch);
      await onLinked();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending("");
      onPending(false);
    }
  }

  return (
    <div className="space-y-2">
      {(["create", "existing"] as const).map((mode) => (
        <button key={mode} onClick={() => run(mode)} disabled={!!pending} className={BUTTON}>
          {pending === mode && <LoaderIcon className="h-5 w-5 animate-spin" />}
          {mode === "create" ? "Create a passkey wallet" : "Use an existing passkey"}
        </button>
      ))}
      <p className="text-xs text-graphite">
        Testnet only. A passkey wallet can be linked to your handles. Claiming and sending from it
        are not available yet.
      </p>
      {error && (
        <p role="alert" className="break-words text-sm text-red-700">
          {error}
        </p>
      )}
    </div>
  );
}
