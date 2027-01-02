"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import type { Session } from "@supabase/supabase-js";
import type { SVGProps } from "react";
import {
  CheckIcon,
  LoaderIcon,
  WalletIcon,
} from "@/components/icons";
import { createClient } from "@/lib/supabase/client";
import { apiFetch, getMe, lookupEmailProviders, type MeResponse } from "@/lib/api";
import { Skeleton } from "@/components/Skeleton";
import { TelegramLogin } from "@/components/TelegramLogin";
import { TelegramSignIn } from "@/components/TelegramSignIn";
import { enabledHandleTypes, type OAuthProviderId } from "@zeekpay/shared";
import {
  OAUTH_ICON,
  displayHandle,
  isOAuthProof,
  oauthHandleTypes,
  oauthProviderForIdentity,
  providerIcon,
  providerRank,
  unsupportedHandleTypes,
} from "@/lib/handle-ui";
import {
  KEY_DOMAIN_MESSAGE,
  buildLinkWalletChallenge,
  deriveBulletPubKey,
  offerPasskey,
  signatureToHex,
} from "@/lib/register";
import { ConnectWallet } from "@/components/ConnectWallet";
import { PasskeyConnect } from "@/components/PasskeyConnect";
import { useFreighterGate } from "@/components/FreighterGate";
import { lobstrDisconnect } from "@/lib/lobstr";

// Sign-in buttons: every enabled handle type proven via Supabase OAuth, that
// also has an icon configured. A type with no icon in OAUTH_ICON is skipped
// here rather than shown with a wrong (mail) icon; see UNSUPPORTED_TYPES
// below for enabled types that are missing more than just an icon.
const PROVIDERS: {
  key: OAuthProviderId;
  label: string;
  icon: (p: SVGProps<SVGSVGElement>) => React.ReactElement;
}[] = oauthHandleTypes().flatMap((h) => {
  const icon = OAUTH_ICON[h.id];
  return icon ? [{ key: h.proof.provider, label: h.label, icon }] : [];
});

// Enabled handle types this screen has no sign-in flow for at all: neither
// OAuth with an icon (PROVIDERS above) nor the hand-built email-OTP form.
// Shown as an explicit "not supported yet" note instead of silently
// vanishing, so flipping a type's `enabled` flag on before its UI flow is
// built is noticeable rather than a quiet no-op.
//
// Telegram is the one type in there that now HAS a flow: it is proven by
// Telegram's own Login Widget rather than by Supabase, so it renders
// TelegramLogin below instead of the note. Everything else keeps the note.
const TELEGRAM_TYPES = unsupportedHandleTypes().filter(
  (h) => h.proof.type === "telegram-widget"
);
const UNSUPPORTED_TYPES = unsupportedHandleTypes().filter(
  (h) => h.proof.type !== "telegram-widget"
);

// Raw auth.identities.provider values that mean "this account signs in through
// OAuth", taken from the registry rather than a hardcoded list, so a type
// enabled there (GitHub) is recognised here without a second edit. X alone
// contributes three of them.
const OAUTH_IDENTITY_PROVIDERS = new Set(
  enabledHandleTypes().flatMap((h) => (isOAuthProof(h.proof) ? h.identityProviders : []))
);

/** "Google", "Google or X", "Google, X or GitHub". */
function joinLabels(labels: string[]): string {
  if (labels.length <= 1) return labels[0] ?? "";
  return `${labels.slice(0, -1).join(", ")} or ${labels[labels.length - 1]}`;
}

const ALL_OAUTH_LABELS = joinLabels(PROVIDERS.map((p) => p.label));

/** The OAuth provider an account signs in with, from the identity providers
 *  /auth/lookup reported. null when none of them is one we offer. */
function oauthOnlyFrom(providers: string[]): OAuthProviderId | null {
  const raw = providers.find((p) => OAUTH_IDENTITY_PROVIDERS.has(p));
  return raw ? oauthProviderForIdentity(raw) : null;
}

const OAUTH_ERRORS: Record<string, string> = {
  missing_code: "The sign-in didn't complete. Start again.",
  access_denied: "The sign-in was cancelled. Start again when you're ready.",
};

export function RegisterFlow({
  oauthError,
  autoProvider,
  changeWallet,
}: {
  oauthError?: string;
  autoProvider?: OAuthProviderId;
  /** Arrived from "Change wallet": run the wallet steps even though one is
   *  already linked. */
  changeWallet?: boolean;
}) {
  const supabase = createClient();

  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [me, setMe] = useState<MeResponse | null>(null);
  const [address, setAddress] = useState("");
  const gate = useFreighterGate();
  const [working, setWorking] = useState<
    "" | "oauth" | "email" | "connect" | "link"
  >("");
  const [passkeyPending, setPasskeyPending] = useState(false);
  const [email, setEmail] = useState("");
  const [emailSent, setEmailSent] = useState(false);
  const [sentAt, setSentAt] = useState(0);
  const [resendIn, setResendIn] = useState(0);
  // provider === null means we know the email is OAuth-only but not which one;
  // the UI then offers every OAuth provider.
  const [oauthOnly, setOauthOnly] = useState<{ provider: OAuthProviderId | null } | null>(null);
  const [changing, setChanging] = useState(Boolean(changeWallet));
  // Unclaimed notes on the wallet being replaced. Shown before the switch:
  // they stay claimable only with that wallet.
  const [unclaimedOnCurrent, setUnclaimedOnCurrent] = useState<number | null>(null);
  // Set when the new wallet belongs to another account and merging it would
  // delete that account. Confirmed explicitly, never silently.
  const [pendingMerge, setPendingMerge] = useState<{
    handles: string[];
    stellar_address: string;
  } | null>(null);
  const [error, setError] = useState(
    oauthError ? (OAUTH_ERRORS[oauthError] ?? "Sign-in failed. Start again.") : ""
  );

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data: sub } = supabase.auth.onAuthStateChange((_e, s) =>
      setSession(s)
    );
    return () => sub.subscription.unsubscribe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-trigger OAuth when arriving from hero buttons with ?provider=
  useEffect(() => {
    if (session === null && autoProvider) {
      signIn(autoProvider);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, autoProvider]);

  const refreshMe = useCallback(async () => {
    try {
      setMe(await getMe());
    } catch (e) {
      // /me can transiently 404 right after signup (profile row not created
      // yet). The backend lazy-heals; a raw error banner here reads as broken.
      console.warn("[refreshMe]", e);
    }
  }, []);

  useEffect(() => {
    if (session) refreshMe();
    else setMe(null);
  }, [session, refreshMe]);

  // Switching wallets strands unclaimed notes on the outgoing key. Count them
  // up front so the confirm can state the real number, not a vague warning.
  useEffect(() => {
    const pubkey = me?.wallet?.bullet_pubkey;
    if (!changing || !pubkey) return;
    let cancelled = false;
    import("@/lib/notes")
      .then(({ countUnclaimedByPubkey }) => countUnclaimedByPubkey([pubkey]))
      .then((counts) => {
        if (!cancelled) setUnclaimedOnCurrent(counts[pubkey] ?? 0);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [changing, me?.wallet?.bullet_pubkey]);

  // Resend cooldown ticker. Client-side is UX only; Supabase enforces the real
  // rate limit server-side (default 60s per email), so a devtools user can't
  // actually spam OTPs by editing this state.
  // ponytail: 60s hard-coded, tighten via env if we ever need per-env tuning.
  useEffect(() => {
    if (!sentAt) return;
    const tick = () => {
      const left = Math.max(0, 60 - Math.floor((Date.now() - sentAt) / 1000));
      setResendIn(left);
      if (left === 0) clearInterval(id);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [sentAt]);

  async function signIn(provider: OAuthProviderId) {
    setError("");
    setWorking("oauth");
    const { error: oauthErr } = await supabase.auth.signInWithOAuth({
      provider,
      options: { redirectTo: `${window.location.origin}/auth/callback` },
    });
    if (oauthErr) {
      setError(oauthErr.message);
      setWorking("");
    }
  }

  async function signInWithEmail() {
    if (resendIn > 0) return;
    setError("");
    setWorking("email");
    const trimmed = email.trim();

    // Catch OAuth-only accounts before Supabase silently drops the OTP.
    // Skipped when we're already on the "check inbox" screen (resend path):
    // the user has confirmed the flow, no need to re-check.
    if (!emailSent) {
      const { providers } = await lookupEmailProviders(trimmed).catch(() => ({
        providers: [] as string[],
      }));
      const hasEmail = providers.includes("email");
      const oauth = oauthOnlyFrom(providers);
      if (providers.length > 0 && !hasEmail && oauth) {
        setWorking("");
        setOauthOnly({ provider: oauth });
        return;
      }
    }

    // Try sign-in first (shouldCreateUser: false). If Supabase says the user
    // doesn't exist, retry as signup so new users still get a link. Doing it
    // this order avoids Supabase silently dropping magic links for existing
    // OAuth-only accounts under the anti-enumeration user_repeated_signup guard.
    const opts = { emailRedirectTo: `${window.location.origin}/auth/callback` };
    let { error: err } = await supabase.auth.signInWithOtp({
      email: trimmed,
      options: { ...opts, shouldCreateUser: false },
    });
    if (err && /not found|user does not exist|Signups.*disabled/i.test(err.message)) {
      const retry = await supabase.auth.signInWithOtp({
        email: trimmed,
        options: { ...opts, shouldCreateUser: true },
      });
      err = retry.error;
    }
    setWorking("");
    if (err) {
      // Supabase's phrasing when an email is registered but has no email
      // identity (OAuth-only) OR when OTP signup is disabled. Either way, the
      // right next step is to try the OAuth provider(s), not to retry OTP.
      // We don't know which provider from Supabase; call lookup for the exact
      // one, fall back to offering both.
      if (/signups?.*not allowed|user_repeated_signup|user already registered/i.test(err.message)) {
        const { providers } = await lookupEmailProviders(trimmed).catch(() => ({
          providers: [] as string[],
        }));
        setOauthOnly({ provider: oauthOnlyFrom(providers) });
        return;
      }
      setError(
        err.message?.trim()
          ? err.message
          : "Couldn't send the link. Email delivery is misconfigured. Try again shortly."
      );
    } else {
      setEmailSent(true);
      setSentAt(Date.now());
    }
  }

  async function signOut() {
    const { clearUnlock } = await import("@/lib/unlock_cache");
    clearUnlock();
    // The page load below would cut off LOBSTR's disconnect request.
    await Promise.all([lobstrDisconnect(), supabase.auth.signOut()]);
    setMe(null);
    setAddress("");
    // Bounce to home so every page's local state clears on remount.
    window.location.assign("/");
  }

  async function connectWallet() {
    setError("");
    setWorking("connect");
    try {
      const { freighterRequestAccess } = await import("@/lib/freighter");
      const { address: addr } = await freighterRequestAccess();
      setAddress(addr);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setWorking("");
    }
  }

  async function linkWallet(confirmMerge = false) {
    const userId = me?.userId ?? session?.user.id;
    if (!userId) return;
    setError("");
    setWorking("link");
    try {
      const { freighterSignMessage } = await import("@/lib/freighter");

      const domainSig = await freighterSignMessage(KEY_DOMAIN_MESSAGE, address);
      const zeekPayPubKey = deriveBulletPubKey(signatureToHex(domainSig));

      const challenge = buildLinkWalletChallenge(userId);
      const linkSig = await freighterSignMessage(challenge, address);
      const signature = signatureToHex(linkSig);

      const res = await apiFetch("/wallet/link", {
        method: "POST",
        body: JSON.stringify({
          stellarAddress: address,
          zeekPayPubKey,
          signature,
          ...(confirmMerge ? { confirmMerge: true } : {}),
        }),
      });
      // Railway/Vercel error pages come back as HTML; guard against JSON.parse
      // crashing so the user sees a real reason instead of "Unexpected token <".
      const raw = await res.text();
      const body = raw.startsWith("{")
        ? (JSON.parse(raw) as {
            detail?: string;
            error?: string;
            account?: { handles: string[]; stellar_address: string };
          })
        : {};
      // This wallet belongs to another account. Linking it absorbs that
      // account and deletes it, so ask before doing anything.
      if (res.status === 409 && body.error === "merge_required" && body.account) {
        setPendingMerge(body.account);
        return;
      }
      if (!res.ok)
        throw new Error(
          body.detail ?? body.error ?? `Link failed (${res.status}). Backend may be down or a stale build is deployed.`
        );
      setPendingMerge(null);
      setChanging(false);
      setUnclaimedOnCurrent(null);
      await refreshMe();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setWorking("");
    }
  }

  // ---- Loading session ----
  if (session === undefined) {
    return (
      <div className="space-y-4">
        <div className="space-y-4 rounded-2xl border border-fog bg-white p-5">
          <Skeleton className="h-7 w-20" />
          <Skeleton className="h-11 rounded-xl" />
          <Skeleton className="h-11 rounded-full" />
          <div className="flex items-center gap-3">
            <div className="h-px flex-1 bg-fog" />
            <Skeleton className="h-3 w-6" />
            <div className="h-px flex-1 bg-fog" />
          </div>
          <Skeleton className="h-11 rounded-full" />
          <Skeleton className="h-11 rounded-full" />
          <div className="mt-5 flex items-center justify-center gap-2 border-t border-fog pt-4">
            <span className="h-1.5 w-6 rounded-full bg-fog" />
            <span className="h-1.5 w-1.5 rounded-full bg-fog" />
            <span className="h-1.5 w-1.5 rounded-full bg-fog" />
          </div>
        </div>
      </div>
    );
  }

  const linkedWallet = me?.wallet ?? null;
  const handles = me?.identities ?? [];
  const primaryHandle = handles[0]
    ? displayHandle(handles[0].provider, handles[0].handle)
    : (session?.user.email ?? "");
  // While changing wallets the flow re-enters the wallet step even though one
  // is already linked.
  const needsWallet = !linkedWallet || changing;
  const stepIndex = !session ? 0 : needsWallet ? 1 : 2;
  const stepCount = 3;

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-fog bg-white p-5">
      {/* Step 1: sign in */}
      {!session && !emailSent && !oauthOnly && (
        <div className="space-y-4">
          <h2 className="text-xl font-bold tracking-tight">Sign in</h2>
          <div className="space-y-2">
            <input
              type="email"
              placeholder="Email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && email.trim() && working !== "email")
                  signInWithEmail();
              }}
              disabled={working === "email"}
              className="w-full rounded-xl border border-fog bg-white px-4 py-2.5 placeholder-graphite/70 focus:border-ink focus:outline-none disabled:opacity-50"
            />
            <button
              onClick={signInWithEmail}
              disabled={working === "email" || !email.trim()}
              className="flex w-full items-center justify-center rounded-full bg-ink px-5 py-3 font-semibold text-paper transition-colors hover:bg-ink/85 disabled:opacity-40"
            >
              {working === "email" ? (
                <LoaderIcon className="h-5 w-5 animate-spin" />
              ) : (
                "Sign in"
              )}
            </button>
          </div>
          <div className="flex items-center gap-3 text-xs text-graphite">
            <span className="h-px flex-1 bg-fog" />
            or
            <span className="h-px flex-1 bg-fog" />
          </div>
          {PROVIDERS.map((p) => (
            <button
              key={p.key}
              onClick={() => signIn(p.key)}
              disabled={working === "oauth"}
              className="flex w-full items-center justify-center gap-3 rounded-full border border-fog bg-white px-5 py-3 font-medium transition-colors hover:border-graphite disabled:opacity-50"
            >
              {working === "oauth" ? (
                <LoaderIcon className="h-5 w-5 animate-spin" />
              ) : (
                <p.icon className="h-5 w-5" />
              )}
              <span>Continue with {p.label}</span>
            </button>
          ))}
          {/* Telegram is not a Supabase provider, so it cannot go through
              signIn() above; TelegramSignIn carries its own flow. It shares
              `working` all the same, so all five buttons spin together
              whichever one was pressed. */}
          {TELEGRAM_TYPES.length > 0 && (
            <TelegramSignIn
              busy={working === "oauth"}
              onBusy={(b) => setWorking(b ? "oauth" : "")}
            />
          )}
          {UNSUPPORTED_TYPES.map((h) => (
            <div
              key={h.id}
              className="flex w-full items-center justify-center rounded-full border border-fog px-5 py-3 font-medium text-graphite"
            >
              {h.label} sign-in is not supported yet.
            </div>
          ))}
        </div>
      )}

      {/* Step 1b: oauth-only account detected */}
      {!session && oauthOnly && (() => {
        // A known provider narrows to one button, otherwise offer them all.
        const matched = PROVIDERS.filter((x) => x.key === oauthOnly.provider);
        const known = matched.length > 0 ? matched : PROVIDERS;
        const label = matched.length === 1 ? matched[0].label : ALL_OAUTH_LABELS;
        return (
          <div className="space-y-4">
            <h2 className="text-xl font-bold tracking-tight">
              Continue with {label}
            </h2>
            <p className="text-sm text-graphite">
              <span className="font-medium text-ink">{email}</span> is already
              signed up with {label}. Use {matched.length === 1 ? "that" : "one of those"} to sign in.
            </p>
            {known.map((p, i) => (
              <button
                key={p.key}
                onClick={() => signIn(p.key)}
                disabled={working === "oauth"}
                className={`flex w-full items-center justify-center gap-3 rounded-full px-5 py-3 font-semibold transition-colors disabled:opacity-40 ${
                  i === 0
                    ? "bg-ink text-paper hover:bg-ink/85"
                    : "border border-fog bg-white hover:border-graphite"
                }`}
              >
                {working === "oauth" ? (
                  <LoaderIcon className="h-5 w-5 animate-spin" />
                ) : (
                  <p.icon className="h-5 w-5" />
                )}
                Continue with {p.label}
              </button>
            ))}
            <button
              onClick={() => {
                setOauthOnly(null);
                setError("");
              }}
              className="flex w-full items-center justify-center rounded-full border border-fog bg-white px-5 py-3 font-medium transition-colors hover:border-graphite"
            >
              Use a different email
            </button>
          </div>
        );
      })()}

      {/* Step 1c: check your inbox */}
      {!session && emailSent && (
        <div className="space-y-4">
          <h2 className="text-xl font-bold tracking-tight">Check your inbox</h2>
          <p className="text-sm text-graphite">
            Sign-in link sent to{" "}
            <span className="font-medium text-ink">{email}</span>.
          </p>
          <button
            onClick={signInWithEmail}
            disabled={working === "email" || resendIn > 0}
            className="flex w-full items-center justify-center rounded-full bg-ink px-5 py-3 font-semibold text-paper transition-colors hover:bg-ink/85 disabled:opacity-40"
          >
            {working === "email" ? (
              <LoaderIcon className="h-5 w-5 animate-spin" />
            ) : resendIn > 0 ? (
              `Resend in ${resendIn}s`
            ) : (
              "Resend link"
            )}
          </button>
          <button
            onClick={() => {
              setEmailSent(false);
              setSentAt(0);
              setResendIn(0);
              setError("");
            }}
            className="flex w-full items-center justify-center rounded-full border border-fog bg-white px-5 py-3 font-medium transition-colors hover:border-graphite"
          >
            Use a different email
          </button>
        </div>
      )}

      {/* Step 2: attach a wallet */}
      {session && needsWallet && !address && (
        <div className="space-y-4">
          <h2 className="text-xl font-bold tracking-tight">
            {changing ? "Change wallet" : "Attach a wallet"}
          </h2>
          {changing && linkedWallet ? (
            <p className="text-sm text-graphite">
              Payments to{" "}
              <span className="font-medium text-ink">{primaryHandle || "you"}</span> will
              go to the new wallet. Connect that wallet below.
            </p>
          ) : (
            <p className="text-sm text-graphite">
              Bullet needs a Stellar wallet to claim payments sent to{" "}
              <span className="font-medium text-ink">{primaryHandle || "you"}</span>.
            </p>
          )}
          <ConnectWallet
            state={gate.state}
            busy={working === "connect" || passkeyPending}
            onConnected={connectWallet}
          />
          {me && offerPasskey(me, changing) && (
            <PasskeyConnect
              userId={me.userId}
              userName={primaryHandle || "bullet"}
              onLinked={refreshMe}
              onPending={setPasskeyPending}
            />
          )}
          {changing ? (
            <button
              onClick={() => {
                setChanging(false);
                setAddress("");
              }}
              className="flex w-full items-center justify-center rounded-full border border-fog bg-white px-5 py-3 font-medium text-graphite transition-colors hover:border-graphite hover:text-ink"
            >
              Cancel
            </button>
          ) : (
            <button
              onClick={signOut}
              className="flex w-full items-center justify-center rounded-full border border-fog bg-white px-5 py-3 font-medium text-graphite transition-colors hover:border-graphite hover:text-ink"
            >
              Sign out
            </button>
          )}
        </div>
      )}

      {/* Step 2b: confirm the connected wallet */}
      {session && needsWallet && address && (
        <div className="space-y-4">
          <h2 className="text-xl font-bold tracking-tight">Confirm this wallet</h2>
          <p className="text-sm text-graphite">
            Your wallet will ask you to sign twice: once to derive your Bullet
            keys, once to prove ownership.
          </p>
          <div className="flex items-center gap-3 rounded-xl border border-fog px-4 py-3">
            <WalletIcon className="h-4 w-4 shrink-0 text-graphite" />
            <span className="min-w-0 flex-1 truncate font-mono text-sm">
              {address.slice(0, 6)}…{address.slice(-6)}
            </span>
            <CheckIcon className="h-4 w-4 shrink-0 text-signal" />
          </div>

          {/* Switching: state plainly what stays behind on the old wallet. */}
          {changing && linkedWallet && (
            <div className="space-y-2 rounded-xl border border-amber bg-amber/10 px-4 py-3 text-sm">
              <p>
                Your Bullet keys come from the wallet that signs, so new payments
                will be encrypted to{" "}
                <span className="font-mono">
                  {address.slice(0, 6)}…{address.slice(-6)}
                </span>{" "}
                instead.
              </p>
              {unclaimedOnCurrent !== null && unclaimedOnCurrent > 0 && (
                <p>
                  {unclaimedOnCurrent} unclaimed{" "}
                  {unclaimedOnCurrent === 1 ? "note stays" : "notes stay"} on{" "}
                  <span className="font-mono">
                    {linkedWallet.stellar_address.slice(0, 6)}…
                    {linkedWallet.stellar_address.slice(-6)}
                  </span>
                  . Nothing on-chain connects the two wallets, so only that wallet
                  can claim them. Keep it, or claim first and switch after.
                </p>
              )}
            </div>
          )}

          {/* The new wallet already belongs to another account. */}
          {pendingMerge ? (
            <div className="space-y-3 rounded-xl border border-amber bg-amber/10 px-4 py-3 text-sm">
              <p>
                This wallet is linked to another Bullet account
                {pendingMerge.handles.length > 0 && (
                  <> holding {pendingMerge.handles.join(", ")}</>
                )}
                . Linking it moves those handles here and deletes that account.
                This cannot be undone.
              </p>
              <div className="flex gap-2">
                <button
                  onClick={() => linkWallet(true)}
                  disabled={working === "link"}
                  className="flex-1 rounded-full bg-ink px-4 py-2 font-medium text-paper transition-colors hover:bg-ink/85 disabled:opacity-50"
                >
                  Merge and link
                </button>
                <button
                  onClick={() => {
                    setPendingMerge(null);
                    setAddress("");
                  }}
                  className="flex-1 rounded-full border border-fog bg-white px-4 py-2 font-medium transition-colors hover:border-graphite"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button
              onClick={() => linkWallet()}
              disabled={working === "link"}
              className="flex w-full items-center justify-center gap-2 rounded-full bg-ink px-5 py-3 font-semibold text-paper transition-colors hover:bg-ink/85 disabled:opacity-50"
            >
              {working === "link" && (
                <LoaderIcon className="h-5 w-5 animate-spin" />
              )}
              {working === "link"
                ? "Waiting for your wallet…"
                : changing
                  ? "Sign and switch wallet"
                  : "Sign and link wallet"}
            </button>
          )}
          <button
            onClick={() => setAddress("")}
            className="flex w-full items-center justify-center rounded-full border border-fog bg-white px-5 py-3 font-medium transition-colors hover:border-graphite"
          >
            Use a different wallet
          </button>
        </div>
      )}

      {/* Step 3: done */}
      {session && linkedWallet && !changing && (
        <div className="space-y-4">
          <h2 className="text-xl font-bold tracking-tight">You&apos;re ready</h2>
          <p className="text-sm text-graphite">
            Payments to your handles land in your inbox. Only your wallet can
            claim them.
          </p>
          <div className="space-y-2">
            {[...handles]
              .sort((a, b) => providerRank(a.provider) - providerRank(b.provider))
              .map((h) => {
                const Icon = providerIcon(h.provider);
                return (
                  <div
                    key={`${h.provider}:${h.handle}`}
                    className="flex items-center gap-3 rounded-xl border border-fog px-4 py-3 text-sm"
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span className="min-w-0 flex-1 truncate font-medium">
                      {displayHandle(h.provider, h.handle)}
                    </span>
                  </div>
                );
              })}
          </div>
          {/* Telegram proves ownership through its own Login Widget, not
              Supabase, so it can only be added once there is a session to
              attach it to: here, not on the sign-in step above. */}
          {TELEGRAM_TYPES.some(
            (t) => !t.identityProviders.some((p) => handles.some((h) => h.provider === p))
          ) && <TelegramLogin onLinked={refreshMe} />}
          <Link
            href="/inbox"
            className="flex w-full items-center justify-center rounded-full bg-ink px-5 py-3 text-center font-semibold text-paper transition-colors hover:bg-ink/85"
          >
            Open inbox
          </Link>
          <Link
            href="/send"
            className="flex w-full items-center justify-center rounded-full border border-fog bg-white px-5 py-3 text-center font-medium transition-colors hover:border-graphite"
          >
            Send money
          </Link>
        </div>
      )}

        <div
          className="mt-5 flex items-center justify-center gap-2 border-t border-fog pt-4"
          aria-label={`Step ${stepIndex + 1} of ${stepCount}`}
        >
          {Array.from({ length: stepCount }).map((_, i) => (
            <span
              key={i}
              className={`h-1.5 rounded-full transition-all ${i === stepIndex ? "w-6 bg-ink" : i < stepIndex ? "w-1.5 bg-ink" : "w-1.5 bg-fog"}`}
            />
          ))}
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </div>
      )}
    </div>
  );
}
