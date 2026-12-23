import { createClient } from "@/lib/supabase/client";

export const RESOLVER_URL =
  process.env.NEXT_PUBLIC_RESOLVER_URL ?? "http://localhost:3001";

/**
 * Fetch a backend resolver route with the caller's Supabase access token.
 * Use for authenticated routes (/me, /wallet/link). Throws if no session.
 */
export async function apiFetch(path: string, init: RequestInit = {}) {
  const supabase = createClient();
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) throw new Error("Not signed in");

  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${session.access_token}`);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  return fetch(`${RESOLVER_URL}${path}`, { ...init, headers });
}

/** A wallet the account linked before switching. Notes addressed to its Bullet
 *  key are claimable only by reconnecting this wallet. */
export interface PreviousWallet {
  stellar_address: string;
  bullet_pubkey: string;
  unlinked_at: string;
}

export interface MeResponse {
  authenticated: boolean;
  userId: string;
  identities: { provider: string; handle?: string }[];
  wallet: {
    stellar_address: string;
    bullet_pubkey: string;
    previous?: PreviousWallet[];
  } | null;
  unreadCount: number;
}

export type ActivityType = "send" | "claim" | "fund" | "withdraw" | "transact";

export interface ActivityItem {
  id: string;
  type: ActivityType;
  amount: number;
  token_id: number;
  tx_hash: string | null;
  handle: string | null;
  /** Claim rows only: which note this claim spent. */
  note_id: string | null;
  created_at: string;
}

export async function postActivity(row: {
  type: ActivityType;
  amount: number;
  tokenId?: number;
  txHash?: string;
  handle?: string;
  noteId?: string;
}): Promise<void> {
  await apiFetch("/activity", {
    method: "POST",
    body: JSON.stringify(row),
  }).catch(() => {}); // best-effort
}

export async function getActivity(): Promise<ActivityItem[]> {
  const res = await apiFetch("/activity");
  if (!res.ok) return [];
  const json = (await res.json()) as { items: ActivityItem[] };
  return json.items;
}

/**
 * Look up which auth providers an email is registered with. Public endpoint.
 * Used by the sign-in flow to detect OAuth-only accounts before wasting a
 * magic-link send that Supabase would silently drop.
 */
export async function lookupEmailProviders(
  email: string
): Promise<{ exists: boolean; providers: string[] }> {
  const res = await fetch(
    `${RESOLVER_URL}/auth/lookup?email=${encodeURIComponent(email)}`
  );
  if (!res.ok) return { exists: false, providers: [] };
  return res.json();
}

/**
 * Trade a verified Telegram login for a Supabase session token, creating the
 * account if this Telegram has never signed in here before.
 *
 * Unauthenticated on purpose: this is what produces the session, so there is
 * none to send. The backend re-verifies Telegram's signature before it mints
 * anything, and returns a one-time `token_hash` the caller exchanges through
 * supabase.auth.verifyOtp.
 */
export async function telegramSignIn(
  user: Record<string, string | number>
): Promise<{ token_hash: string; created: boolean; handle: string }> {
  const res = await fetch(`${RESOLVER_URL}/telegram/signin`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(user),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { detail?: string };
    throw new Error(body.detail ?? `Telegram sign-in failed (${res.status}).`);
  }
  return res.json();
}

/**
 * Remove the caller's Telegram handle.
 *
 * Telegram has no auth.identities row, so supabase.auth.unlinkIdentity cannot
 * reach it; this is the equivalent. The backend refuses when Telegram is the
 * account's only remaining way in.
 */
export async function telegramUnlink(): Promise<void> {
  const res = await apiFetch("/telegram/link", { method: "DELETE" });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { detail?: string };
    throw new Error(body.detail ?? `Could not remove Telegram (${res.status}).`);
  }
}

export async function getMe(): Promise<MeResponse> {
  const res = await apiFetch("/me");
  if (!res.ok) throw new Error(`/me failed (${res.status})`);
  return res.json();
}
