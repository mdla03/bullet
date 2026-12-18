"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { ResolveCandidate, ResolveResult } from "@zeekpay/shared";
import { displayCanonical } from "@/lib/handle-ui";
import { computeRecipientDigest } from "@/lib/recipient";
import { deriveStealthDigest } from "@/lib/stealth";
import { computeCommitment } from "@/lib/commitment";
import { depositNote } from "@/lib/deposit";
import { encodeClaimLink, type ClaimPayload } from "@/lib/claim_link";
import { postNote } from "@/lib/notes";
import { apiFetch, postActivity } from "@/lib/api";
import {
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  LoaderIcon,
} from "@/components/icons";
import { CandidateRow, RecipientRow } from "@/components/RecipientRow";
import { ErrorDetails } from "@/components/ErrorDetails";
import {
  FreighterGate,
  FreighterLostAccess,
  isFreighterAccessLost,
  useFreighterGate,
} from "@/components/FreighterGate";
import { Skeleton } from "@/components/Skeleton";
import { humanizeChainError } from "@/lib/chain_errors";
import Link from "next/link";
import type { PoolSendStep } from "@/lib/pool_send";

/** Shown under the recipient row once /resolve 404s: plain, factual, no
 *  promise of more anonymity or speed than the invite flow actually gives. */
const INVITE_COPY =
  "This person hasn't joined Bullet yet. They'll get a claim link to redeem the funds.";

const RESOLVER_URL =
  process.env.NEXT_PUBLIC_RESOLVER_URL ?? "http://localhost:3001";
const CONTRACT_ID = process.env.NEXT_PUBLIC_CONTRACT_ID ?? "";
// Claim links live in messages the sender pastes to the recipient. Localhost
// URLs are useless there, so prefer the configured public URL over
// window.location.origin. Falls back to the prod domain if neither is set.
function getFrontendUrl() {
  return process.env.NEXT_PUBLIC_FRONTEND_URL ?? "https://sendbullet.xyz";
}

// Token configuration: id, label, unit presets, decimals (stroops).
interface TokenConfig {
  id: number;
  label: string;
  prefix: string;  // "$" for USDC, "" for XLM
  presets: readonly number[];
  decimals: bigint;
}
const TOKENS: TokenConfig[] = [
  { id: 0, label: "USDC", prefix: "$", presets: [1, 10, 50, 100], decimals: 10_000_000n },
  { id: 1, label: "XLM",  prefix: "",  presets: [10, 50, 100, 500], decimals: 10_000_000n },
  { id: 2, label: "USDT", prefix: "$", presets: [1, 10, 50, 100], decimals: 10_000_000n },
];

// Upper bound for a base-unit amount: the contract truncates to u64
// (contracts/zeekpay/src/lib.rs AMOUNT_MAX_EXCLUSIVE = 1 << 64), but
// ClaimPayload.amount (frontend/src/lib/claim_link.ts) carries the amount as
// a JS `number` through JSON, the claim URL, and the notes table. A number
// stops representing every integer exactly above Number.MAX_SAFE_INTEGER, so
// that (much smaller) bound is the one that actually protects against a
// silently rounded amount and is used here.
const MAX_STROOPS = (1n << 64n) - 1n;
const MAX_SAFE_STROOPS = BigInt(Number.MAX_SAFE_INTEGER);
// Smaller of the two bounds; MAX_STROOPS is AMOUNT_MAX_EXCLUSIVE - 1 from contracts/zeekpay/src/lib.rs.
const AMOUNT_UPPER_BOUND = MAX_STROOPS < MAX_SAFE_STROOPS ? MAX_STROOPS : MAX_SAFE_STROOPS;

/** Parse a decimal amount string into base units for `token`, validating
 * sign, decimal precision, and the u64 / safe-integer bound above. */
function parseAmountInput(
  input: string,
  token: TokenConfig
): { stroops: bigint; error?: undefined } | { stroops?: undefined; error: string } {
  const trimmed = input.trim();
  if (!trimmed) return { error: "Enter an amount." };
  const match = /^(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return { error: "Enter a valid amount." };
  const decimalPlaces = token.decimals.toString().length - 1;
  const [, intPart, fracPart = ""] = match;
  if (fracPart.length > decimalPlaces)
    return { error: `${token.label} supports at most ${decimalPlaces} decimal places.` };
  const stroops = BigInt(intPart) * token.decimals + BigInt(fracPart.padEnd(decimalPlaces, "0") || "0");
  if (stroops <= 0n) return { error: "Amount must be greater than zero." };
  if (stroops > AMOUNT_UPPER_BOUND) return { error: "That amount is too large." };
  return { stroops };
}

/** Base units to a trimmed decimal string, e.g. 25000000n -> "2.5". */
function formatUnits(v: bigint, token: TokenConfig): string {
  const places = token.decimals.toString().length - 1;
  const frac = (v % token.decimals).toString().padStart(places, "0").replace(/0+$/, "");
  return `${v / token.decimals}${frac ? `.${frac}` : ""}`;
}

type Step =
  | "idle"
  | "computing"
  | "signing"
  | "submitting"
  | PoolSendStep
  | "done"
  | "error";

const SEND_STEPS: { key: Step; label: string }[] = [
  { key: "computing", label: "Creating the one-time commitment" },
  { key: "signing", label: "Sign in Freighter" },
  { key: "submitting", label: "Submitting to Stellar" },
];

// Hidden-amount send. Proving can take a while, so each stage is listed.
const HIDDEN_STEPS: { key: Step; label: string }[] = [
  { key: "preparing", label: "Checking your private balance" },
  { key: "proving", label: "Proving and sending privately" },
  { key: "delivering", label: "Delivering to the recipient" },
];

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      onClick={() => {
        navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      }}
      className={`flex w-full items-center justify-center gap-2 rounded-full border px-5 py-2.5 text-sm font-medium transition-colors ${
        copied
          ? "border-signal/40 bg-signal/10 text-signal"
          : "border-fog bg-white hover:border-graphite"
      }`}
    >
      {copied ? (
        <CheckIcon className="h-4 w-4" />
      ) : (
        <CopyIcon className="h-4 w-4" />
      )}
      {copied ? "Copied to clipboard!" : label}
    </button>
  );
}

export function SendForm({ initialRecipient }: { initialRecipient?: string }) {
  const [recipient, setRecipient] = useState(initialRecipient ?? "");
  const [resolved, setResolved] = useState<ResolveResult | null>(null);
  const [unregistered, setUnregistered] = useState<string | null>(null);
  // type/avatarUrl/profileUrl from the chosen candidate in a 404's
  // result.candidates (backend/src/resolver.ts); undefined fields for every
  // other unregistered handle type.
  const [unregisteredInfo, setUnregisteredInfo] = useState<{
    type?: string;
    avatarUrl?: string | null;
    profileUrl?: string | null;
  } | null>(null);
  // Picker rows, shared by two /resolve outcomes distinguished by
  // `pickerMode`: "ambiguous" (HTTP 300 - several *registered* people match,
  // picking one re-resolves it) and "unregistered" (HTTP 404 with more than
  // one candidate - the query is plausible as more than one *unregistered*
  // platform, e.g. bare "elonmusk" is both a valid X handle and a confirmed
  // GitHub login; picking one sets that specific recipient directly, see
  // onSelect below).
  const [candidates, setCandidates] = useState<ResolveCandidate[] | null>(null);
  const [pickerMode, setPickerMode] = useState<"ambiguous" | "unregistered">(
    "ambiguous"
  );
  // Set instead of `unregistered` when a 404 query names no plausible invite
  // target at all (empty result.candidates from the backend).
  const [notFoundHandle, setNotFoundHandle] = useState(false);
  const [expiryDays, setExpiryDays] = useState<15 | 30>(30);
  const [resolving, setResolving] = useState(false);
  const [selectedToken, setSelectedToken] = useState(TOKENS[0]);
  const [amountInput, setAmountInput] = useState("");
  const [step, setStep] = useState<Step>("idle");
  const [claimLink, setClaimLink] = useState("");
  const [notePosted, setNotePosted] = useState(false);
  const [sentAsInvite, setSentAsInvite] = useState(false);
  const [txHash, setTxHash] = useState("");
  const [error, setError] = useState("");
  const [inviteWarn, setInviteWarn] = useState(false);
  const [dontWarnAgain, setDontWarnAgain] = useState(false);
  const [hideAmount, setHideAmount] = useState(false);
  const [hiddenSent, setHiddenSent] = useState(false);
  const [hiddenDelivered, setHiddenDelivered] = useState(true);
  const gate = useFreighterGate();

  const busy =
    step === "computing" ||
    step === "signing" ||
    step === "submitting" ||
    step === "preparing" ||
    step === "proving" ||
    step === "delivering";
  // Hidden sending only applies to a registered recipient with a Bullet key.
  const canHide = !!resolved?.zeekPayPubKey;
  const hidden = hideAmount && canHide;
  const activeSteps = hidden ? HIDDEN_STEPS : SEND_STEPS;
  const stepIndex = activeSteps.findIndex((s) => s.key === step);
  const parsedAmount = useMemo(
    () => parseAmountInput(amountInput, selectedToken),
    [amountInput, selectedToken]
  );
  const amountStroops = parsedAmount.stroops ?? null;
  const amountErrorMsg = amountInput.trim() ? parsedAmount.error : undefined;

  // Sender's balance of the selected token; null while loading or if it can't
  // be read, in which case the send is not blocked.
  const [balance, setBalance] = useState<bigint | null>(null);
  const hasRecipient = !!(resolved || unregistered);
  // Refetch on token or recipient change and once when a send completes, so
  // the balance is fresh. Reset to null only on a token change (no flicker).
  const sendDone = step === "done";
  const balanceTokenRef = useRef(selectedToken.id);
  useEffect(() => {
    if (!hasRecipient) return;
    let cancelled = false;
    if (balanceTokenRef.current !== selectedToken.id) {
      balanceTokenRef.current = selectedToken.id;
      setBalance(null);
    }
    (async () => {
      const { freighterGetAddressIfAllowed } = await import("@/lib/freighter");
      const addr = await freighterGetAddressIfAllowed();
      if (!addr) return;
      const { fetchTokenBalance } = await import("@/lib/balance");
      const b = await fetchTokenBalance(selectedToken.id, addr);
      if (!cancelled) setBalance(b);
    })();
    return () => {
      cancelled = true;
    };
  }, [hasRecipient, selectedToken.id, sendDone]);
  // Hidden sends spend one note already in the pool, so the largest ready note
  // of this token is the limit. null while unknown.
  const [hiddenAvail, setHiddenAvail] = useState<bigint | null>(null);
  useEffect(() => {
    if (!canHide) return;
    let cancelled = false;
    let stop: (() => void) | undefined;
    (async () => {
      const { freighterGetAddressIfAllowed } = await import("@/lib/freighter");
      const addr = await freighterGetAddressIfAllowed();
      if (!addr || cancelled) return;
      const [{ listNotes }, { largestReady }, { watchPool }] = await Promise.all([
        import("@/lib/pool_wallet"),
        import("@/lib/pool_send"),
        import("@/lib/pool_send_deps"),
      ]);
      if (cancelled) return;
      const update = () => {
        const top = largestReady(listNotes(addr), selectedToken.id);
        if (!cancelled) setHiddenAvail(top ? top.note.value : 0n);
      };
      update();
      // Promote arriving funds and retry undelivered payments in the background.
      stop = watchPool(addr, update);
    })();
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [canHide, selectedToken.id, sendDone]);
  const hiddenShort =
    hidden && amountStroops !== null && (hiddenAvail === null || amountStroops > hiddenAvail);
  // A hidden send makes no deposit, so the wallet balance does not limit it.
  const insufficient =
    !hidden && balance !== null && amountStroops !== null && amountStroops > balance;
  const insufficientMsg = insufficient
    ? `Not enough ${selectedToken.label}. You have ${formatUnits(balance, selectedToken)} ${selectedToken.label}.`
    : "";
  // Why the send is blocked, or null when it can go ahead.
  const sendBlock =
    amountStroops === null || insufficient || hiddenShort
      ? insufficientMsg ||
        amountErrorMsg ||
        (hiddenShort ? "Not enough in your private balance." : "Enter a valid amount.")
      : null;

  // Arriving from the hero send box: resolve the prefilled handle right away.
  const autoResolved = useRef(false);
  useEffect(() => {
    if (initialRecipient?.trim() && !autoResolved.current) {
      autoResolved.current = true;
      handleResolve();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** `query` overrides the input box, so picking a candidate below can
   *  re-resolve its canonical handle without waiting for a state update. The
   *  candidate's own type/avatarUrl/profileUrl are already on the row that
   *  was clicked; this re-resolves the canonical handle, whose 200 response
   *  carries the same fields for the RecipientRow header. */
  async function handleResolve(query?: string) {
    const q = (query ?? recipient).trim();
    if (!q) return;
    setError("");
    setResolving(true);
    setResolved(null);
    setUnregistered(null);
    setUnregisteredInfo(null);
    setCandidates(null);
    setPickerMode("ambiguous");
    setNotFoundHandle(false);
    try {
      const res = await fetch(`${RESOLVER_URL}/resolve?q=${encodeURIComponent(q)}`);
      const result: ResolveResult = await res.json();
      // 300: the name matches more than one person. Ask instead of guessing.
      if (res.status === 300 && result.candidates?.length) {
        setCandidates(result.candidates);
        return;
      }
      // 404 is the only "nobody owns this handle", and so the only case where
      // sending an invite is the right offer. Every other non-200 is a
      // resolver problem, and treating it as unregistered would send real
      // money into an invite the recipient never asked for.
      if (res.status === 404) {
        // The backend already excludes GitHub unless it confirmed the login
        // exists (resolver.ts's unregisteredCandidatesFor) and includes every
        // other type whose parse() accepted the query, so this just branches
        // on the count: nothing plausible, one specific recipient (unchanged
        // flow, keeping `unregistered` as the raw query - the same form the
        // invite path, e.g. an email's stored handle, has always used), or
        // more than one platform to ask between (a bare name that is e.g.
        // both a valid X handle and a confirmed GitHub login - each a
        // different real recipient).
        const list = result.candidates ?? [];
        if (list.length === 0) {
          setNotFoundHandle(true);
          return;
        }
        if (list.length > 1) {
          setPickerMode("unregistered");
          setCandidates(list);
          return;
        }
        setUnregistered(q);
        setUnregisteredInfo({
          type: list[0].type,
          avatarUrl: list[0].avatarUrl,
          profileUrl: list[0].profileUrl,
        });
        return;
      }
      if (res.status === 429) {
        setError("Too many lookups from this connection. Wait a minute and try again.");
        return;
      }
      if (!res.ok || !result.found || !result.stellarAddress) {
        setError("The Bullet resolver returned an unexpected response. Try again.");
        return;
      }
      setRecipient(q);
      setResolved(result);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(
        msg === "Failed to fetch"
          ? "Can't reach the Bullet resolver. Check that the backend is running, then try again."
          : msg
      );
    } finally {
      setResolving(false);
    }
  }

  function reset() {
    setResolved(null);
    setUnregistered(null);
    setUnregisteredInfo(null);
    setCandidates(null);
    setPickerMode("ambiguous");
    setNotFoundHandle(false);
    setStep("idle");
    setClaimLink("");
    setNotePosted(false);
    setSentAsInvite(false);
    setHiddenSent(false);
    setTxHash("");
    setError("");
  }

  async function handleSendInvite() {
    if (!unregistered) return;
    if (sendBlock || amountStroops === null) {
      setError(sendBlock ?? "Enter a valid amount.");
      return;
    }
    const amount = amountStroops;
    setError("");
    setClaimLink("");
    setTxHash("");
    try {
      const { freighterRequestAccess, freighterSignTransaction } = await import(
        "@/lib/freighter"
      );
      const { address: senderAddress } = await freighterRequestAccess();

      // Get a per-invite custody Stellar wallet from the backend.
      setStep("computing");
      const prepRes = await apiFetch("/invite/prepare", { method: "POST", body: "{}" });
      if (!prepRes.ok) {
        const err = (await prepRes.json().catch(() => ({}))) as { detail?: string };
        throw new Error(`Invite setup failed: ${err.detail ?? prepRes.status}`);
      }
      const { custodyStellarAddress, custodySecret } = (await prepRes.json()) as {
        custodyStellarAddress: string;
        custodySecret: string;
      };

      const recipientDigest = await computeRecipientDigest(custodyStellarAddress);

      const secretBytes = new Uint8Array(32);
      crypto.getRandomValues(secretBytes);
      secretBytes[0] = 0;
      const secret = Array.from(secretBytes)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      const secretBigInt = BigInt("0x" + secret);

      // Commitment computed locally so the claim secret never leaves the tab.
      const commitment = computeCommitment(
        secretBigInt.toString(),
        recipientDigest.toString(),
        amount.toString(),
        String(selectedToken.id)
      );
      const commitmentBigInt = BigInt(commitment);

      setStep("signing");
      const hash = await depositNote(
        senderAddress,
        commitmentBigInt,
        amount,
        async (xdr) => {
          setStep("submitting");
          return freighterSignTransaction(
            xdr,
            process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015"
          );
        },
        selectedToken.id
      );
      setTxHash(hash);

      const payload: ClaimPayload = {
        secret,
        recipientDigest: recipientDigest.toString(),
        amount: Number(amount),
        tokenId: selectedToken.id,
        contractId: CONTRACT_ID,
        network: "testnet",
        recipientHandle: unregistered,
      };
      setClaimLink(encodeClaimLink(payload, getFrontendUrl()));

      const commitInv = await apiFetch("/invite/commit", {
        method: "POST",
        body: JSON.stringify({
          handle: unregistered,
          amount: Number(amount),
          claimPayload: payload,
          custodyStellarAddress,
          custodySecret,
          expiresInDays: expiryDays,
        }),
      });
      if (!commitInv.ok) {
        // Non-fatal: deposit already happened. Sender still has the claim link
        // to hand off manually if the backend hiccups.
        const err = (await commitInv.json().catch(() => ({}))) as { detail?: string };
        console.warn("invite_record failed", err);
      }

      postActivity({ type: "send", amount: Number(amount), tokenId: selectedToken.id, txHash: hash, handle: unregistered });
      window.dispatchEvent(new Event("bullet:send-complete"));
      setSentAsInvite(true);
      setStep("done");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStep("error");
    }
  }

  /** Hide the amount: pay from funds already in the private balance.
   *  The implementation lives in lib/pool_send.ts, shared with /pool. */
  async function handleSendHidden() {
    if (!resolved?.zeekPayPubKey) return;
    if (sendBlock || amountStroops === null) {
      setError(sendBlock ?? "Enter a valid amount.");
      return;
    }
    const amount = amountStroops;
    setError("");
    setClaimLink("");
    setTxHash("");
    setStep("preparing");

    try {
      const { freighterRequestAccess, freighterSignMessage, freighterSignTransaction } =
        await import("@/lib/freighter");
      const { address: senderAddress } = await freighterRequestAccess();
      // The pool is keyed to your Bullet key, derived from one wallet signature.
      const { signatureToHex, KEY_DOMAIN_MESSAGE } = await import("@/lib/register");
      const { deriveBulletKeys } = await import("@/lib/notes");
      const keys = deriveBulletKeys(
        signatureToHex(await freighterSignMessage(KEY_DOMAIN_MESSAGE, senderAddress))
      );
      const [{ poolSend }, { realPoolSendDeps }] = await Promise.all([
        import("@/lib/pool_send"),
        import("@/lib/pool_send_deps"),
      ]);
      const passphrase =
        process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015";
      const result = await poolSend(
        senderAddress,
        {
          amount,
          tokenId: selectedToken.id,
          ownerPubKeyHex: keys.pubKeyHex,
          recipientPubKeyHex: resolved.zeekPayPubKey,
          recipientHandle: recipient.trim(),
        },
        realPoolSendDeps(senderAddress, (xdr) => freighterSignTransaction(xdr, passphrase)),
        setStep
      );
      setTxHash(result.txHash);
      setHiddenSent(true);
      setHiddenDelivered(result.delivered);
      // No activity row: it would post the amount this mode exists to hide.
      window.dispatchEvent(new Event("bullet:send-complete"));
      setStep("done");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStep("error");
    }
  }

  async function handleSend() {
    if (!resolved?.stellarAddress) return;
    if (sendBlock || amountStroops === null) {
      setError(sendBlock ?? "Enter a valid amount.");
      return;
    }
    const amount = amountStroops;
    setError("");
    setClaimLink("");
    setTxHash("");

    try {
      // 1. Connect Freighter wallet
      const { freighterRequestAccess, freighterSignTransaction } = await import(
        "@/lib/freighter"
      );
      const { address: senderAddress } = await freighterRequestAccess();

      // 2. Derive per-payment stealth recipientDigest via ECDH with recipient's bullet key.
      setStep("computing");
      const { recipientDigest: recipientDigestDec, ephemeralPubHex } =
        deriveStealthDigest(resolved.zeekPayPubKey!);
      // 3. Generate random 32-byte secret; zero top byte so value < BLS12-381 r.
      const secretBytes = new Uint8Array(32);
      crypto.getRandomValues(secretBytes);
      secretBytes[0] = 0;
      const secret = Array.from(secretBytes)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      const secretBigInt = BigInt("0x" + secret);

      // 4. Compute commitment locally so the claim secret never leaves the tab.
      const commitment = computeCommitment(
        secretBigInt.toString(),
        recipientDigestDec,
        amount.toString(),
        String(selectedToken.id)
      );
      const commitmentBigInt = BigInt(commitment);

      // 5. Build, sign, submit deposit transaction
      setStep("signing");
      const hash = await depositNote(
        senderAddress,
        commitmentBigInt,
        amount,
        async (xdr) => {
          setStep("submitting");
          return freighterSignTransaction(
            xdr,
            process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015"
          );
        },
        selectedToken.id
      );
      setTxHash(hash);

      // 6. Build claim link
      const payload: ClaimPayload = {
        secret,
        recipientDigest: recipientDigestDec,
        amount: Number(amount),
        tokenId: selectedToken.id,
        contractId: CONTRACT_ID,
        network: "testnet",
        recipientHandle: recipient.trim(),
        ephemeralPubkey: ephemeralPubHex,
      };
      setClaimLink(encodeClaimLink(payload, getFrontendUrl()));

      // 7. Deliver to their Bullet inbox (encrypted to their published key).
      // Best-effort: the claim link above works even if this fails.
      if (resolved.zeekPayPubKey) {
        try {
          await postNote(payload, resolved.zeekPayPubKey);
          setNotePosted(true);
        } catch {
          setNotePosted(false);
        }
      }
      postActivity({ type: "send", amount: Number(amount), tokenId: selectedToken.id, txHash: hash, handle: recipient.trim() });
      window.dispatchEvent(new Event("bullet:send-complete"));
      setStep("done");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStep("error");
    }
  }

  const displayAmt = amountInput.trim() ? `${selectedToken.prefix}${amountInput.trim()}` : "";

  // Nothing here works without Freighter, so ask for it before the form.
  if (step === "idle" && gate.state !== "ready") {
    return gate.state === "checking" ? (
      <div className="space-y-3 rounded-2xl border border-fog bg-white p-6">
        <Skeleton className="h-6 w-32" />
        <Skeleton className="h-11 rounded-full" />
      </div>
    ) : (
      <FreighterGate state={gate.state} onClick={gate.connect} busy={gate.connecting} />
    );
  }

  // ---- Success state ----
  if (step === "done") {
    return (
      <div className="space-y-4">
        <div className="overflow-hidden rounded-2xl border border-fog bg-white">
          <div className="flex flex-col items-center gap-3 px-6 pb-5 pt-8 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-signal/10">
              <CheckIcon className="h-6 w-6 text-signal" />
            </div>
            <p className="text-sm font-medium text-graphite">Sent</p>
            <p className="text-3xl font-bold tracking-tight">
              {displayAmt} {selectedToken.label}
            </p>
            <p className="text-sm text-graphite">
              to{" "}
              <span className="font-medium text-ink">
                {displayCanonical(recipient.trim())}
              </span>
              {sentAsInvite && (
                <>
                  {" · "}refunded after {expiryDays} days if unclaimed
                </>
              )}
            </p>
          </div>

          {hiddenSent ? (
            <p className="border-t border-fog px-5 py-4 text-sm text-graphite">
              {hiddenDelivered ? (
                <>
                  The amount stayed private. {displayCanonical(recipient.trim())} can
                  withdraw it from their private balance.
                </>
              ) : (
                <>
                  The amount stayed private. Delivery to{" "}
                  {displayCanonical(recipient.trim())} did not go through yet and
                  retries automatically when you next open Bullet.
                </>
              )}
            </p>
          ) : (
            <div className="border-t border-fog px-5 py-4">
              <CopyButton text={claimLink} label={notePosted ? "Copy backup link" : "Copy claim link"} />
            </div>
          )}

          {txHash && (
            <a
              href={`https://stellar.expert/explorer/testnet/tx/${txHash}`}
              target="_blank"
              rel="noreferrer"
              className="flex items-center justify-center gap-1.5 border-t border-fog px-5 py-3 text-xs text-graphite transition-colors hover:bg-paper hover:text-ink"
            >
              <ExternalLinkIcon className="h-3.5 w-3.5" />
              View on stellar.expert
            </a>
          )}
        </div>

        <button
          onClick={() => {
            reset();
            setRecipient("");
          }}
          className="flex w-full items-center justify-center rounded-full bg-ink px-5 py-3 font-semibold text-paper transition-colors hover:bg-ink/85"
        >
          Send another
        </button>
      </div>
    );
  }

  const showAmountStep = !!(resolved || unregistered);
  const recipientCanonical = (resolved ? recipient : unregistered ?? "").trim();
  const recipientLabel = displayCanonical(recipientCanonical);
  // Unregistered GitHub logins get a real public avatar + profile (only ever
  // set when the backend confirmed the account exists - see resolver.ts's
  // unregisteredCandidatesFor); every other unregistered type has neither, so
  // that state stays text-only rather than showing a fake placeholder face.
  const unregisteredGithub =
    unregistered && unregisteredInfo?.type === "github" ? unregisteredInfo : null;

  return (
    <div className="space-y-4">
    <div className="space-y-5 rounded-2xl border border-fog bg-white p-6">
      {!showAmountStep ? (
        <div className="space-y-3">
          <input
            type="text"
            placeholder="@handle or email"
            value={recipient}
            onChange={(e) => setRecipient(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && recipient.trim() && !resolving)
                handleResolve();
            }}
            disabled={resolving}
            className="w-full rounded-xl border border-fog bg-white px-4 py-3 placeholder-graphite/70 focus:border-ink focus:outline-none disabled:opacity-50"
          />
          <button
            onClick={() => handleResolve()}
            disabled={resolving || !recipient.trim()}
            className="flex w-full items-center justify-center rounded-full bg-ink px-5 py-3 font-semibold text-paper transition-colors hover:bg-ink/85 disabled:opacity-40"
          >
            {resolving ? (
              <LoaderIcon className="h-5 w-5 animate-spin" />
            ) : (
              "Find recipient"
            )}
          </button>

          {candidates && (
            <div className="space-y-2 rounded-xl border border-fog p-3">
              <p className="text-sm text-graphite">
                {pickerMode === "unregistered"
                  ? "Nobody with this name has joined Bullet yet. Pick where to send the claim link."
                  : "More than one person goes by that name. Pick who you meant."}
              </p>
              {candidates.map((c) => (
                <CandidateRow
                  key={c.handle}
                  candidate={c}
                  disabled={resolving}
                  onSelect={() => {
                    setRecipient(displayCanonical(c.handle));
                    if (pickerMode === "unregistered") {
                      // Set state directly instead of round-tripping through
                      // handleResolve(c.handle): parseGithub also strips a
                      // leading "@" (shared/src/handles.ts's unnamespace), so
                      // an X canonical like "@elonmusk" still parses as a
                      // github candidate too, and re-querying it would land
                      // back on this same multi-candidate branch instead of
                      // picking the chosen platform. c.handle is already this
                      // type's canonical form, and its avatarUrl/profileUrl
                      // are already the confirmed values from the 404
                      // response, so no extra request is needed.
                      setCandidates(null);
                      setUnregistered(c.handle);
                      setUnregisteredInfo({
                        type: c.type,
                        avatarUrl: c.avatarUrl,
                        profileUrl: c.profileUrl,
                      });
                    } else {
                      // Ambiguous match among registered people: re-resolve
                      // the chosen canonical handle to fetch their real
                      // stellarAddress etc.
                      handleResolve(c.handle);
                    }
                  }}
                />
              ))}
            </div>
          )}

          {notFoundHandle && (
            <p className="px-1 text-sm text-graphite">
              No one found for that handle.
            </p>
          )}
        </div>
      ) : (
        <>
          {resolved ? (
            <RecipientRow
              name={recipientLabel.replace(/^@/, "")}
              type={resolved.type}
              handle={recipientLabel}
              avatarUrl={resolved.avatarUrl}
              profileUrl={resolved.profileUrl}
              onChange={reset}
              changeDisabled={busy}
            />
          ) : unregisteredGithub ? (
            <div className="space-y-2">
              <RecipientRow
                name={recipientLabel.replace(/^@/, "")}
                type={unregisteredGithub.type}
                handle={recipientLabel}
                avatarUrl={unregisteredGithub.avatarUrl}
                profileUrl={unregisteredGithub.profileUrl}
                onChange={reset}
                changeDisabled={busy}
              />
              <p className="px-1 text-xs text-graphite">{INVITE_COPY}</p>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex items-center gap-3 rounded-xl border border-fog px-3 py-3">
                <p className="min-w-0 flex-1 truncate text-sm font-medium text-ink">
                  {recipientLabel}
                </p>
                <button
                  onClick={reset}
                  disabled={busy}
                  className="shrink-0 rounded-full border border-fog px-3 py-1.5 text-xs font-medium text-graphite transition-colors hover:border-graphite hover:text-ink disabled:opacity-50"
                >
                  Change
                </button>
              </div>
              <p className="px-1 text-xs text-graphite">{INVITE_COPY}</p>
            </div>
          )}

          <div className="relative flex rounded-full border border-fog p-1">
            <div
              className="absolute bottom-1 top-1 rounded-full bg-ink transition-[left] duration-300 ease-out"
              style={{
                width: `calc((100% - 8px) / ${TOKENS.length})`,
                left: `calc(4px + ${TOKENS.findIndex((t) => t.id === selectedToken.id)} * (100% - 8px) / ${TOKENS.length})`,
              }}
              aria-hidden
            />
            {TOKENS.map((t) => (
              <button
                key={t.id}
                onClick={() => {
                  setSelectedToken(t);
                  setAmountInput("");
                }}
                disabled={busy}
                className={`relative z-10 flex-1 rounded-full px-4 py-2 text-sm font-medium transition-colors duration-200 disabled:opacity-50 ${
                  selectedToken.id === t.id
                    ? "text-paper"
                    : "text-graphite hover:text-ink"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className="space-y-1.5">
            <label htmlFor="send-amount" className="block px-1 text-sm font-medium">
              Amount
            </label>
            <div className="relative">
              <input
                id="send-amount"
                type="text"
                inputMode="decimal"
                placeholder="Enter any amount"
                value={amountInput}
                onChange={(e) => setAmountInput(e.target.value)}
                disabled={busy}
                className="w-full rounded-xl border border-fog bg-white px-4 py-3 pr-16 text-lg font-bold tracking-tight placeholder-graphite/70 focus:border-ink focus:outline-none disabled:opacity-50"
              />
              <span className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-sm font-medium text-graphite">
                {selectedToken.label}
              </span>
            </div>
            {amountErrorMsg && (
              <p className="text-sm text-amber">{amountErrorMsg}</p>
            )}
            {!hidden && insufficientMsg && (
              <p className="text-sm text-amber">{insufficientMsg}</p>
            )}
          </div>

          <div className="space-y-2">
          <p className="px-1 text-xs text-graphite">Quick amounts</p>
          <div className="grid grid-cols-4 gap-2">
            {selectedToken.presets.map((d) => (
              <button
                key={d}
                onClick={() => setAmountInput(String(d))}
                disabled={busy}
                className={`rounded-xl border px-2 py-4 text-lg font-bold transition-all duration-200 ease-out active:scale-95 disabled:opacity-50 ${
                  amountInput.trim() === String(d)
                    ? "border-ink bg-ink text-paper shadow-md shadow-ink/10"
                    : "border-fog text-graphite hover:border-graphite"
                }`}
              >
                {selectedToken.prefix}{d}
              </button>
            ))}
          </div>
          </div>

          {canHide && (
            <fieldset className="space-y-1.5">
              <legend className="px-1 text-sm font-medium">Pay from</legend>
              <div className="relative flex rounded-full border border-fog p-1">
                <div
                  className="absolute bottom-1 top-1 rounded-full bg-ink transition-[left] duration-300 ease-out"
                  style={{
                    width: `calc((100% - 8px) / 2)`,
                    left: `calc(4px + ${hidden ? 1 : 0} * (100% - 8px) / 2)`,
                  }}
                  aria-hidden
                />
                {[
                  { hide: false, label: "Wallet" },
                  {
                    hide: true,
                    label:
                      hiddenAvail === null
                        ? "Private"
                        : `Private \u00b7 up to ${formatUnits(hiddenAvail, selectedToken)} ${selectedToken.label}`,
                  },
                ].map((o) => (
                  <button
                    key={String(o.hide)}
                    onClick={() => setHideAmount(o.hide)}
                    disabled={busy}
                    aria-pressed={hidden === o.hide}
                    className={`relative z-10 flex-1 rounded-full px-4 py-2 text-sm font-medium transition-colors duration-200 disabled:opacity-50 ${
                      hidden === o.hide ? "text-paper" : "text-graphite hover:text-ink"
                    }`}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            </fieldset>
          )}

          {unregistered && (
            <div className="relative flex rounded-full border border-fog p-1">
              <div
                className="absolute bottom-1 top-1 rounded-full bg-ink transition-[left] duration-300 ease-out"
                style={{
                  width: `calc((100% - 8px) / 2)`,
                  left: `calc(4px + ${expiryDays === 15 ? 0 : 1} * (100% - 8px) / 2)`,
                }}
                aria-hidden
              />
              {[15, 30].map((d) => (
                <button
                  key={d}
                  onClick={() => setExpiryDays(d as 15 | 30)}
                  disabled={busy}
                  className={`relative z-10 flex-1 rounded-full px-4 py-2 text-xs font-medium transition-colors duration-200 disabled:opacity-50 ${
                    expiryDays === d ? "text-paper" : "text-graphite hover:text-ink"
                  }`}
                >
                  Refund after {d} days
                </button>
              ))}
            </div>
          )}

          {busy ? (
            <div className="space-y-2.5 rounded-xl border border-fog bg-paper p-4">
              {activeSteps.map((s, i) => (
                <div key={s.key} className="flex items-center gap-3 text-sm">
                  {i < stepIndex ? (
                    <CheckIcon className="h-4 w-4 shrink-0 text-signal" />
                  ) : i === stepIndex ? (
                    <LoaderIcon className="h-4 w-4 shrink-0 animate-spin" />
                  ) : (
                    <span className="h-4 w-4 shrink-0 rounded-full border border-fog" />
                  )}
                  <span className={i === stepIndex ? "text-ink" : "text-graphite"}>
                    {s.label}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <button
              onClick={() => {
                if (unregistered) {
                  const skip = localStorage.getItem("bullet-hide-invite-warning") === "1";
                  if (skip) {
                    handleSendInvite();
                  } else {
                    setInviteWarn(true);
                  }
                } else if (hidden) {
                  handleSendHidden();
                } else {
                  handleSend();
                }
              }}
              disabled={sendBlock !== null}
              className="flex w-full items-center justify-center rounded-full bg-ink px-5 py-3 font-semibold text-paper transition-colors hover:bg-ink/85 disabled:opacity-40"
            >
              {amountStroops === null
                ? "Enter an amount"
                : hiddenShort
                ? "Not enough in your private balance"
                : `Send ${displayAmt} ${selectedToken.label} ${unregistered ? "as invite" : hidden ? "with the amount hidden" : "silently"}`}
            </button>
          )}
          {hiddenShort && !busy && (
            <Link
              href="/pool"
              className="flex w-full items-center justify-center rounded-full border border-ink px-5 py-2.5 text-sm font-semibold transition-colors hover:bg-paper"
            >
              Add funds
            </Link>
          )}
        </>
      )}
    </div>

      {error &&
        (isFreighterAccessLost(error) ? (
          <FreighterLostAccess onRetry={unregistered ? handleSendInvite : hidden ? handleSendHidden : handleSend} />
        ) : (
          <div className="break-words rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700">
            <ErrorDetails message={humanizeChainError(error, undefined, "send")} details={error} />
          </div>
        ))}

      {inviteWarn && unregistered && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 p-4 backdrop-blur-sm"
          onClick={() => setInviteWarn(false)}
        >
          <div
            className="w-full max-w-sm space-y-4 rounded-2xl border border-fog bg-white p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-bold tracking-tight">
              {displayCanonical(unregistered)} isn&apos;t on Bullet yet
            </h3>
            <p className="text-sm text-graphite">
              The funds sit in a custody wallet and land in their inbox the
              moment they sign up. If they don&apos;t claim within{" "}
              <span className="font-medium text-ink">{expiryDays} days</span>,
              you get them back.
            </p>
            <label className="flex items-center gap-2 text-sm text-graphite">
              <input
                type="checkbox"
                checked={dontWarnAgain}
                onChange={(e) => setDontWarnAgain(e.target.checked)}
                className="h-4 w-4 rounded border-fog accent-ink"
              />
              Don&apos;t show this again
            </label>
            <div className="flex gap-2 pt-1">
              <button
                onClick={() => setInviteWarn(false)}
                className="flex-1 rounded-full border border-fog bg-white px-5 py-2.5 font-medium transition-colors hover:border-graphite"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  if (dontWarnAgain)
                    localStorage.setItem("bullet-hide-invite-warning", "1");
                  setInviteWarn(false);
                  handleSendInvite();
                }}
                className="flex-1 rounded-full bg-ink px-5 py-2.5 font-semibold text-paper transition-colors hover:bg-ink/85"
              >
                Send anyway
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
