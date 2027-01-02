"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { decodeClaimLink, type ClaimPayload } from "@/lib/claim_link";
import { claimNote } from "@/lib/claim_tx";
import { proveBrowser } from "@/lib/prove_browser";
import { createClient } from "@/lib/supabase/client";
import { getMe } from "@/lib/api";
import { freighterEnsureAccess, freighterGetAddressIfAllowed } from "@/lib/freighter";
import { humanizeChainError } from "@/lib/chain_errors";
import { AlertCircleIcon, ChevronDownIcon, InboxIcon } from "@/components/icons";
import { ErrorDetails } from "@/components/ErrorDetails";
import {
  ConnectFreighterButton,
  ConnectLobstrButton,
  FreighterLostAccess,
  InstallFreighterLink,
  isFreighterAccessLost,
  useFreighterGate,
} from "@/components/FreighterGate";

const TOKEN_LABELS: Record<number, string> = { 0: "USDC", 1: "XLM", 2: "USDT" };
const TOKEN_DECIMALS: Record<number, number> = { 0: 10_000_000, 1: 10_000_000, 2: 10_000_000 };

type Step =
  | "no_link"
  | "invalid"
  | "ready"
  | "connecting"
  | "matched"
  | "proving"
  | "signing"
  | "submitting"
  | "done"
  | "error";

const STEP_LABELS: Partial<Record<Step, string>> = {
  proving: "Generating proof…",
  signing: "Waiting for your wallet…",
  submitting: "Submitting…",
};

function init(encoded: string): { step: Step; payload: ClaimPayload | null } {
  if (!encoded) return { step: "no_link", payload: null };
  const payload = decodeClaimLink(`http://localhost/claim?p=${encoded}`);
  if (!payload) return { step: "invalid", payload: null };
  return { step: "ready", payload };
}

export function ClaimView({ encoded }: { encoded: string }) {
  const [{ step, payload }, setState] = useState<{
    step: Step;
    payload: ClaimPayload | null;
  }>(() => init(encoded));
  const [connectedAddress, setConnectedAddress] = useState("");
  const [txHash, setTxHash] = useState("");
  const [proveDetail, setProveDetail] = useState("");
  const [error, setError] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const gate = useFreighterGate();

  // If the visitor is signed in with a linked wallet AND Freighter has this
  // origin whitelisted (returns address without a popup), skip the manual
  // Connect Wallet step and jump straight to "matched".
  useEffect(() => {
    if (step !== "ready") return;
    let cancelled = false;
    (async () => {
      const supabase = createClient();
      const { data } = await supabase.auth.getSession();
      if (cancelled || !data.session) return;
      const me = await getMe().catch(() => null);
      const linkedAddress = me?.wallet?.stellar_address;
      if (cancelled || !linkedAddress) return;
      const freighterAddress = await freighterGetAddressIfAllowed();
      if (cancelled || !freighterAddress) return;
      if (freighterAddress !== linkedAddress) return;
      setConnectedAddress(freighterAddress);
      setState((s) => ({ ...s, step: "matched" }));
    })();
    return () => {
      cancelled = true;
    };
  }, [step]);

  async function handleConnect() {
    setError("");
    setState((s) => ({ ...s, step: "connecting" }));
    try {
      const { freighterRequestAccess } = await import("@/lib/freighter");
      const { address } = await freighterRequestAccess();
      setConnectedAddress(address);
      setState((s) => ({ ...s, step: "matched" }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setState((s) => ({ ...s, step: "error" }));
    }
  }

  async function handleClaim() {
    setError("");
    const p = payload!;

    try {
      // 0. Freighter first, so its popup opens from the click rather than
      // after a 15-30 s proof, by which time the grant may have dropped.
      await freighterEnsureAccess();

      // 1. Generate ZK proof locally (browser). Secret never leaves the tab.
      setProveDetail("Loading proving assets…");
      setState((s) => ({ ...s, step: "proving" }));

      const {
        proof_a,
        proof_b,
        proof_c,
        nullifier,
        root,
        amountCommitmentX,
        amountCommitmentY,
      } = await proveBrowser(
        BigInt("0x" + p.secret).toString(),
        p.recipientDigest,
        String(p.amount),
        String(p.tokenId ?? 0),
        (stage) => {
          if (stage === "proving") setProveDetail("Generating proof (~15-30 s)…");
          else if (stage === "path") setProveDetail("Fetching Merkle path…");
        }
      );

      // 2. Sign + submit claim tx via Freighter (root already posted server-side inside /prove)
      setState((s) => ({ ...s, step: "signing" }));
      const { freighterSignTransaction } = await import("@/lib/freighter");

      // Convert decimal recipientDigest to 32-byte big-endian hex for contract.
      const rdHex = BigInt(p.recipientDigest).toString(16).padStart(64, "0");

      const hash = await claimNote(
        connectedAddress,
        proof_a,
        proof_b,
        proof_c,
        root,
        nullifier,
        rdHex,
        BigInt(p.amount),
        async (xdr) => {
          setState((s) => ({ ...s, step: "submitting" }));
          return freighterSignTransaction(
            xdr,
            process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015"
          );
        },
        p.tokenId ?? 0,
        amountCommitmentX,
        amountCommitmentY,
        (label) => setProveDetail(label)
      );

      setTxHash(hash);
      setState((s) => ({ ...s, step: "done" }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setState((s) => ({ ...s, step: "matched" }));
    }
  }

  // ── render ──────────────────────────────────────────────────────────────────

  if (step === "no_link") {
    return (
      <div className="mx-auto max-w-xs space-y-4">
        <div className="flex flex-col items-center gap-3 rounded-2xl border border-fog bg-white p-8 text-center">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-paper">
            <InboxIcon className="h-5 w-5 text-graphite" />
          </div>
          <p className="font-medium">No claim link found</p>
        </div>
        <Link
          href="/"
          className="flex w-full items-center justify-center rounded-full bg-ink px-5 py-3 font-semibold text-paper transition-colors hover:bg-ink/85"
        >
          Back home
        </Link>
      </div>
    );
  }

  if (step === "invalid") {
    return (
      <div className="mx-auto max-w-xs space-y-4">
        <div className="flex flex-col items-center gap-3 rounded-2xl border border-fog bg-white p-8 text-center">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-paper">
            <AlertCircleIcon className="h-5 w-5 text-graphite" />
          </div>
          <p className="font-medium">Invalid claim link</p>
        </div>
        <Link
          href="/"
          className="flex w-full items-center justify-center rounded-full bg-ink px-5 py-3 font-semibold text-paper transition-colors hover:bg-ink/85"
        >
          Back home
        </Link>
      </div>
    );
  }

  if (!payload) return null;

  // Link-minted payloads omit contractId/network to stay short; fall back to
  // env / the demo default for display.
  const tId = payload.tokenId ?? 0;
  const tokenLabel = TOKEN_LABELS[tId] ?? "USDC";
  const decimals = TOKEN_DECIMALS[tId] ?? 10_000_000;
  const displayAmount = payload.amount / decimals;
  const amountStr = (tId === 0 || tId === 2) ? `$${displayAmount}` : `${displayAmount}`;

  const contractId =
    payload.contractId ?? process.env.NEXT_PUBLIC_CONTRACT_ID ?? "";
  const network = payload.network ?? "testnet";
  const shortContract = contractId
    ? `${contractId.slice(0, 8)}…${contractId.slice(-4)}`
    : "unknown";

  const busy =
    step === "connecting" ||
    step === "proving" ||
    step === "signing" ||
    step === "submitting";
  // Only a claim (tx/RPC) failure carries a raw HostError log worth
  // expanding; a Freighter connect failure is already a short, human line.
  // handleClaim's catch is the only place that sets an error while leaving
  // step at "matched" (it also never advances past "matched" for the
  // in-progress steps), so that's a reliable signal a shown error came from
  // a claim rather than a connect attempt (handleConnect's catch always
  // moves to step "error").
  const errorIsClaim = step === "matched";

  return (
    <div className="space-y-6">
      {/* Note card */}
      <div className="rounded-2xl border border-fog bg-white px-6 py-6">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/wordmark.svg" alt="bullet" className="h-5 w-auto" />
        <p className="mt-4 text-5xl font-bold tracking-tight">
          {amountStr} {tokenLabel}
        </p>
        <p className="mt-1 text-graphite">sent to you, silently</p>
        <div className="mt-5 border-t border-fog pt-4">
          <button
            type="button"
            onClick={() => setAdvancedOpen((o) => !o)}
            aria-expanded={advancedOpen}
            className="flex w-full items-center justify-between text-xs font-medium text-graphite transition-colors hover:text-ink"
          >
            <span>Advanced</span>
            <ChevronDownIcon
              className={`h-3.5 w-3.5 transition-transform duration-300 ${advancedOpen ? "rotate-180" : ""}`}
            />
          </button>
          <div
            className={`grid overflow-hidden transition-[grid-template-rows,opacity] duration-300 ease-out ${
              advancedOpen ? "mt-3 grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
            }`}
          >
            <div className="min-h-0 space-y-1 text-sm text-graphite">
              <p>
                Network: <span className="text-ink">{network}</span>
              </p>
              <p>
                Contract:{" "}
                <span className="font-mono text-ink">{shortContract}</span>
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Error */}
      {error &&
        (errorIsClaim && isFreighterAccessLost(error) ? (
          <FreighterLostAccess onRetry={handleClaim} />
        ) : (
          <div className="rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700">
            <ErrorDetails
              message={errorIsClaim ? humanizeChainError(error, tokenLabel) : error}
              details={errorIsClaim ? error : undefined}
            />
          </div>
        ))}

      {/* Connect button */}
      {(step === "ready" || step === "error" || step === "connecting") &&
        (gate.state === "not-installed" ? (
          <InstallFreighterLink />
        ) : (
          <ConnectFreighterButton onClick={handleConnect} busy={step === "connecting"} />
        ))}
      {(step === "ready" || step === "error") && <ConnectLobstrButton onConnected={handleConnect} />}

      {/* Claim button — after wallet verified */}
      {step === "matched" && (
        <button
          onClick={handleClaim}
          className="w-full rounded-full bg-ink px-4 py-3 font-semibold text-paper transition-colors hover:bg-ink/85"
        >
          Claim {amountStr} {tokenLabel}
        </button>
      )}

      {/* In-progress states */}
      {(step === "proving" || step === "signing" || step === "submitting") && (
        <button
          disabled
          className="w-full rounded-full bg-ink px-4 py-3 font-semibold text-paper opacity-60"
        >
          <span className="mr-2 inline-block h-4 w-4 animate-spin rounded-full border-2 border-paper border-t-transparent align-middle" />
          {STEP_LABELS[step]}
        </button>
      )}
      {(step === "proving" || step === "signing" || step === "submitting") &&
        proveDetail && (
          <p className="text-center text-xs text-graphite">{proveDetail}</p>
        )}

      {/* Done */}
      {step === "done" && (
        <div className="space-y-3 rounded-2xl border border-signal/30 bg-white px-4 py-4">
          <p className="text-sm font-medium text-signal">
            {amountStr} {tokenLabel} claimed
          </p>
          {txHash && (
            <p className="text-xs text-graphite">
              tx:{" "}
              <a
                href={`https://stellar.expert/explorer/testnet/tx/${txHash}`}
                target="_blank"
                rel="noreferrer"
                className="font-mono underline hover:text-ink"
              >
                {txHash.slice(0, 16)}…
              </a>
            </p>
          )}
        </div>
      )}
    </div>
  );
}
