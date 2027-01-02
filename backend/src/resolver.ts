import { fileURLToPath } from "node:url";
import express, { type Request, type Response, type NextFunction } from "express";
import cors from "cors";
import type { ResolveCandidate, ResolveResult } from "@zeekpay/shared";
import { enabledHandleTypes, handleTypeForCanonical } from "@zeekpay/shared";
import * as store from "./store.js";
import * as leaves from "./leaves.js";
import * as tree from "./tree.js";
import * as invite from "./invite.js";
import * as email from "./email.js";
import * as indexer from "./indexer.js";
import { telegramRouter } from "./telegram.js";
import { githubUserExists } from "./github.js";
import { requireAuth, serviceClient } from "./supabase.js";
import { verifyLinkWalletSig, passkeyLinkError, type PasskeyAssertion } from "./verify.js";
import * as passkeyChain from "./passkey_chain.js";
import { PASSKEY_DISABLED, passkeyEnabled } from "./passkey_config.js";
import { relayRouter } from "./relay.js";
import * as StellarSdk from "@stellar/stellar-sdk";
import { CONTRACT_ID, ADMIN_KEY } from "./chain_config.js";

const app = express();
// CORS allowlist (M3). Reflecting any origin with credentials is unsafe and
// technically invalid; restrict to the configured frontend(s). Extra origins
// can be added via CORS_ALLOWED_ORIGINS (comma-separated).
// Known first-party frontends are always allowed so a missing/misconfigured
// env var can't CORS-block the real site; env vars add to (not replace) these.
const DEFAULT_ORIGINS = [
  "http://localhost:3000",
  "https://sendbullet.xyz",
  "https://bullet-frontend.vercel.app",
];
const ALLOWED_ORIGINS = Array.from(
  new Set(
    [
      ...DEFAULT_ORIGINS,
      process.env.FRONTEND_URL,
      process.env.NEXT_PUBLIC_FRONTEND_URL,
      ...(process.env.CORS_ALLOWED_ORIGINS?.split(",") ?? []),
    ]
      .map((o) => o?.trim())
      .filter((o): o is string => !!o)
  )
);
app.use(
  cors({
    origin(origin, cb) {
      // Non-browser clients (curl, server-to-server) send no Origin; allow.
      // Disallowed browser origins get no ACAO header (the browser blocks the
      // response). Return false rather than throwing, which would 500.
      cb(null, !origin || ALLOWED_ORIGINS.includes(origin));
    },
    credentials: true,
  })
);
app.use(express.json());

const CONTRACT_ADDRESS = CONTRACT_ID;
const USDC_SAC = process.env.USDC_SAC_ID ?? "";
const PORT = parseInt(process.env.PORT ?? process.env.RESOLVER_PORT ?? "3001", 10);

// ── validation helpers ────────────────────────────────────────────────────────

const STELLAR_RE = /^G[A-Z2-7]{55}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZEEKPAY_KEY_RE = /^[0-9a-f]{64}$/;
const SIG_RE = /^[0-9a-f]{128}$/;

function badRequest(res: Response, detail: string): void {
  res.status(400).json({ error: "invalid_input", detail });
}

// ── rate limiter (M1) ─────────────────────────────────────────────────────────
// In-memory sliding window keyed by userId (falls back to IP). Guards funder-
// draining routes like /invite/prepare, which funds a custody account with real
// XLM per call. For a single-process demo this is enough; a multi-instance
// deploy needs a shared store (Redis).
export function rateLimit(maxPerWindow: number, windowMs: number) {
  // Per limiter: a shared map lets one route use up, or trim, another's hits.
  const rateBuckets = new Map<string, number[]>();
  return (req: Request, res: Response, next: NextFunction): void => {
    const key =
      (req as Request & { userId?: string }).userId ?? req.ip ?? "anon";
    const now = Date.now();
    const hits = (rateBuckets.get(key) ?? []).filter((t) => now - t < windowMs);
    if (hits.length >= maxPerWindow) {
      res
        .status(429)
        .json({ error: "rate_limited", detail: "Too many requests. Slow down and retry shortly." });
      return;
    }
    hits.push(now);
    rateBuckets.set(key, hits);
    next();
  };
}

/** Answers 503 when `handler` throws, which is how store.ts reports a failed
 *  query. The cause goes to the log only. */
function or503(handler: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      await handler(req, res);
    } catch (e) {
      console.error(`[resolver] ${req.path} failed:`, e);
      res.status(503).json({ error: "unavailable", detail: "Try again shortly." });
    }
  };
}

// ── health + resolve (public) ─────────────────────────────────────────────────

app.get("/health", (_req: Request, res: Response) => {
  // L1: keep the public health probe minimal. The deploy diagnostics (admin
  // pubkey, RPC URL, passphrase, node version) leak fingerprinting info, so
  // they are gated behind HEALTH_DEBUG=1 for local/staging troubleshooting.
  if (process.env.HEALTH_DEBUG !== "1") {
    return void res.json({ ok: true });
  }
  let adminPub: string | null = null;
  let adminError: string | null = null;
  try {
    const k = ADMIN_KEY;
    if (!k) adminError = "not set";
    else {
      adminPub = StellarSdk.Keypair.fromSecret(k).publicKey();
    }
  } catch (e) {
    adminError = String(e).slice(0, 200);
  }
  res.json({
    ok: true,
    contractId: CONTRACT_ID || null,
    adminPub,
    adminError,
    adminKeyLen: ADMIN_KEY.length,
    // Deliberately not chain_config's RPC_URL here: this diagnostic wants to
    // show "default" when neither env var is set, not the concrete fallback
    // URL chain_config resolves to.
    rpcUrl: process.env.BULLET_RPC_URL ?? process.env.SOROBAN_RPC_URL ?? "default",
    networkPassphrase: process.env.NETWORK_PASSPHRASE ?? "default",
    nodeVersion: process.version,
  });
});

// Not-found is 404, not 200, so a client can tell "nobody owns this handle"
// (offer to send an invite) apart from the 300 below ("several people might,
// pick one"). Both bodies carry found:false, so a client that only reads the
// body still behaves as it did.
//
// `candidates` is the same ResolveCandidate shape the 300 ambiguity response
// uses (see unregisteredCandidatesFor below), so the client renders one
// picker for "several registered people might match" and "nobody's
// registered, but more than one platform could be who you mean".
function resolveNotFound(res: Response, candidates: ResolveCandidate[] = []): void {
  res.status(404).json({ found: false, candidates } satisfies ResolveResult);
}

/** Builds the /resolve 404 body's candidate list from the already-parsed
 *  canonical forms (`candidates` below, built once per request from
 *  enabledHandleTypes().parse(q)).
 *
 *  Every type is offered as an invite target except GitHub, which is only
 *  included when GitHub confirms the login is a real account
 *  (githubUserExists): a string can match GitHub's username syntax
 *  (letters/digits/hyphens, <= 39 chars) without belonging to anyone, and
 *  gibberish like "sxjvkbsdhgkjwehgkjwehui" parses fine. Fabricating a
 *  "found" person card for handles nobody owns was the bug this guards.
 *
 *  Runs the GitHub check at most once per request: `parsedCandidates` has at
 *  most one github: entry, since parseGithub produces one canonical form per
 *  query, and this loop touches each candidate once. */
async function unregisteredCandidatesFor(
  parsedCandidates: string[]
): Promise<ResolveCandidate[]> {
  const result: ResolveCandidate[] = [];
  for (const canonical of parsedCandidates) {
    const t = handleTypeForCanonical(canonical);
    if (!t) continue;
    if (t.id === "github") {
      const login = t.format(canonical);
      if (!(await githubUserExists(login))) continue;
      result.push({
        type: "github",
        label: t.label,
        handle: canonical,
        avatarUrl: `https://github.com/${login}.png`,
        profileUrl: t.profileUrl(canonical),
      });
    } else {
      result.push({
        type: t.id,
        label: t.label,
        handle: canonical,
        avatarUrl: null,
        profileUrl: t.profileUrl(canonical),
      });
    }
  }
  return result;
}

// Rate-limited per IP on the same terms as /auth/lookup: /resolve is public
// and answers "does this handle exist", so it leaks account-existence in bulk
// unless the window caps it.
app.get("/resolve", rateLimit(20, 60 * 1000), or503(async (req, res) => {
  const q = String(req.query.q ?? "").trim();
  if (!q || q.length > 256) {
    return void resolveNotFound(res);
  }

  // Every enabled handle type's parse() (shared/src/handles.ts) gets a shot at
  // the raw query, so "torvalds", "@torvalds" and "github:torvalds" all reach
  // the same github:torvalds row. X accepts both "@name" and "x:name" via its
  // own parse(), and email is just another type in this loop.
  const candidates = [
    ...new Set(
      enabledHandleTypes()
        .map((t) => t.parse(q))
        .filter((c): c is string => c !== null)
    ),
  ];
  if (candidates.length === 0) {
    return void resolveNotFound(res);
  }

  const rows = await store.findManyByLookup(candidates);
  const distinctUserIds = [...new Set(rows.map((r) => r.user_id))];

  let userId: string | undefined;
  let matchedRow: store.LookupRow | undefined;
  if (distinctUserIds.length === 1) {
    userId = distinctUserIds[0];
    // Pick deterministically by registry order (the order `candidates` was
    // built in above), not by whatever order Postgres happened to return
    // `rows` in: findManyByLookup's query (store.ts) has no ORDER BY, so when
    // one person has linked more than one handle type under the same name
    // (e.g. GitHub "elonmusk" and X "@elonmusk" both on one account), picking
    // rows[0] / rows.find() shows whichever type the database returned
    // first - unspecified, and not guaranteed to stay the same across
    // identical calls. `candidates` is ordered by enabledHandleTypes(), so
    // this always prefers the same type (X before GitHub) for the same input.
    matchedRow = candidates
      .map((c) => rows.find((r) => r.handle_normalized === c))
      .find((r): r is store.LookupRow => r !== undefined);
  } else if (distinctUserIds.length > 1) {
    // Different candidates belong to different people (e.g. an X "@alice"
    // and a github "github:alice"). If the caller already typed the exact
    // canonical form, that alone says which one they meant; otherwise this
    // is genuinely ambiguous and must not be resolved silently.
    //
    // Compare the case-folded query, not the raw one: canonical forms are
    // lowercase, so "@Alice" and "GitHub:Alice" are the exact canonical form
    // just as much as "@alice" and "github:alice" are, and used to fall
    // through to the ambiguity prompt. Not each row's own parse() of the
    // query: parseGithub("alice") returns "github:alice", which would make a
    // bare name silently pick the GitHub row instead of asking.
    const qCanonical = q.toLowerCase();
    const exact = rows.find((r) => r.handle_normalized === qCanonical);
    if (exact) {
      userId = exact.user_id;
      matchedRow = exact;
    } else {
      res.status(300).json({
        found: false,
        // Label + canonical + avatar/profile per row, so the client renders
        // "GitHub alice" with a real face and a link to verify, without
        // re-deriving a handle type from a namespaced string.
        candidates: rows.map((r) => {
          const t = handleTypeForCanonical(r.handle_normalized);
          return {
            type: t?.id ?? "unknown",
            label: t?.label ?? "Handle",
            handle: r.handle_normalized,
            avatarUrl: r.avatar_url ?? null,
            profileUrl: t?.profileUrl(r.handle_normalized) ?? null,
          };
        }),
      } satisfies ResolveResult);
      return;
    }
  }
  if (!userId || !matchedRow) {
    return void resolveNotFound(res, await unregisteredCandidatesFor(candidates));
  }

  const user = await store.getUser(userId);
  if (!user.wallet) {
    return void resolveNotFound(res, await unregisteredCandidatesFor(candidates));
  }
  const matchedType = handleTypeForCanonical(matchedRow.handle_normalized);
  res.json({
    found: true,
    stellarAddress: user.wallet.stellar_address,
    zeekPayPubKey: user.wallet.bullet_pubkey,
    contractAddress: CONTRACT_ADDRESS,
    usdcSac: USDC_SAC,
    type: matchedType?.id,
    avatarUrl: matchedRow.avatar_url ?? null,
    profileUrl: matchedType?.profileUrl(matchedRow.handle_normalized) ?? null,
  } satisfies ResolveResult);
}));

// ── /auth/lookup: which providers an email is registered with ────────────────
// Used by the sign-in flow to catch OAuth-only accounts (Google/X with no
// email/password identity), where Supabase silently drops signInWithOtp calls
// so no magic link ever arrives. Rate-limited per IP because this leaks
// account-existence (mitigation, not a fix — see /resolve which already does).
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
app.get("/auth/lookup", rateLimit(20, 60 * 1000), async (req: Request, res: Response) => {
  const email = String(req.query.email ?? "").trim().toLowerCase();
  if (!email || email.length > 320 || !EMAIL_RE.test(email))
    return void badRequest(res, "email required");
  const { data, error } = await serviceClient.rpc(
    "identity_providers_for_email",
    { p_email: email }
  );
  if (error) return void res.status(500).json({ error: "lookup_failed", detail: error.message });
  const providers = (data as string[] | null) ?? [];
  res.json({ exists: providers.length > 0, providers });
});

// ── /me: current session user + identities + wallet ───────────────────────────

app.get("/me", requireAuth, or503(async (req, res) => {
  const userId = (req as Request & { userId?: string }).userId!;
  const user = await store.getUser(userId);
  res.json({
    authenticated: true,
    userId: user.id,
    identities: user.identities,
    wallet: user.wallet,
    unreadCount: user.unreadCount,
  });
}));

// ── /wallet/link: attach Stellar wallet to session user ───────────────────────

const isContractAddress = (address: unknown): address is string =>
  typeof address === "string" && StellarSdk.StrKey.isValidContract(address);

const passkeyLinkLimit = rateLimit(10, 10 * 60 * 1000);

/** Switch and rate limit for C addresses only: each of those links reads the
 *  chain. A G address passes straight through. */
function passkeyLinkGate(req: Request, res: Response, next: NextFunction): void {
  if (!isContractAddress(req.body?.stellarAddress)) return next();
  if (!passkeyEnabled())
    return void res.status(503).json({ error: "passkey_disabled", detail: PASSKEY_DISABLED });
  passkeyLinkLimit(req, res, next);
}

app.post("/wallet/link", requireAuth, passkeyLinkGate, async (req: Request, res: Response) => {
  const userId = (req as Request & { userId?: string }).userId!;
  const { stellarAddress, zeekPayPubKey, signature, assertion, confirmMerge } = req.body as {
    stellarAddress?: string;
    zeekPayPubKey?: string;
    signature?: string;
    assertion?: PasskeyAssertion;
    confirmMerge?: boolean;
  };
  const isContract = isContractAddress(stellarAddress);
  if (!stellarAddress || !(isContract || STELLAR_RE.test(stellarAddress)))
    return void badRequest(res, "stellarAddress must be a valid Stellar address (G… or C…)");
  if (!zeekPayPubKey || !ZEEKPAY_KEY_RE.test(zeekPayPubKey))
    return void badRequest(res, "zeekPayPubKey must be a 64-char lowercase hex string");

  let proof: string;
  if (isContract) {
    // A C address has no key of its own: the proof is a WebAuthn assertion
    // checked against the account's on-chain signer.
    if (
      typeof assertion?.authenticatorData !== "string" ||
      typeof assertion.clientDataJSON !== "string" ||
      typeof assertion.signature !== "string"
    )
      return void badRequest(res, "assertion is required for a smart account");
    let account: passkeyChain.SmartAccountState | null;
    try {
      account = await passkeyChain.readSmartAccount(stellarAddress);
    } catch (e) {
      console.error("[resolver] /wallet/link chain read failed:", e);
      return void res.status(503).json({ error: "unavailable", detail: "Try again shortly." });
    }
    const failed = account
      ? passkeyLinkError({
          userId,
          contractId: stellarAddress,
          zeekPayPubKey,
          assertion,
          account,
          allowedOrigins: ALLOWED_ORIGINS,
          rpId: process.env.PASSKEY_RP_ID || process.env.NEXT_PUBLIC_PASSKEY_RP_ID,
        })
      : "account_not_found";
    if (failed) return void res.status(400).json({ error: "invalid_signature", detail: failed });
    proof = `passkey:${assertion.signature}`;
  } else {
    if (!signature || !SIG_RE.test(signature))
      return void badRequest(res, "signature must be a 128-char lowercase hex string");
    if (!verifyLinkWalletSig(userId, stellarAddress, signature))
      return void res.status(400).json({ error: "invalid_signature" });
    proof = signature;
  }

  const result = await store.attachWallet(
    userId,
    {
      stellar_address: stellarAddress,
      bullet_pubkey: zeekPayPubKey,
      signature: proof,
    },
    { confirmMerge: confirmMerge === true }
  );
  // This wallet belongs to another account. Merging deletes that account, so
  // the client must show what gets absorbed and re-send with confirmMerge.
  if ("mergeRequired" in result)
    return void res.status(409).json({ error: "merge_required", account: result.account });
  if ("conflict" in result) return void res.status(409).json({ error: "conflict", detail: result.detail });
  // Best-effort: deliver any pending invites addressed to this user's handles.
  invite.deliverInvitesFor(userId, zeekPayPubKey).catch(() => {});
  res.json({ ok: true, wallet: result.wallet });
});

// ── /telegram/link: Telegram Login Widget proof (telegram.ts) ─────────────────

app.use(telegramRouter(rateLimit(10, 10 * 60 * 1000)));

// ── /relay: fee-sponsored smart account transactions (relay.ts) ───────────────

app.use(relayRouter(requireAuth, rateLimit(20, 10 * 60 * 1000)));

// ── /invite: send-to-unregistered flow ────────────────────────────────────────

app.post("/invite/prepare", requireAuth, rateLimit(5, 10 * 60 * 1000), async (_req: Request, res: Response) => {
  try {
    const custody = await invite.createCustodyAccount();
    res.json({
      custodyStellarAddress: custody.publicKey(),
      custodySecret: custody.secret(),
    });
  } catch (e) {
    res.status(500).json({ error: "custody_setup_failed", detail: String(e) });
  }
});

app.post("/invite/commit", requireAuth, async (req: Request, res: Response) => {
  const userId = (req as Request & { userId?: string }).userId!;
  const { handle, amount, claimPayload, custodyStellarAddress, custodySecret, expiresInDays } =
    req.body as {
      handle?: string;
      amount?: number;
      claimPayload?: unknown;
      custodyStellarAddress?: string;
      custodySecret?: string;
      expiresInDays?: 15 | 30;
    };
  if (!handle || !amount || !claimPayload || !custodyStellarAddress || !custodySecret) {
    return void badRequest(res, "handle, amount, claimPayload, custody fields required");
  }
  const days = expiresInDays === 15 ? 15 : 30;
  try {
    const { id } = await invite.recordInvite({
      senderUserId: userId,
      handle,
      amount,
      claimPayload,
      custody: { publicKey: custodyStellarAddress, secret: custodySecret },
      expiresInDays: days,
    });
    // Best-effort email delivery when the handle is an email address.
    if (email.isEmail(handle)) {
      const cp = claimPayload as { secret: string; recipientDigest: string; amount: number; tokenId?: number };
      const link = email.buildClaimLink(cp);
      email
        .sendClaimEmail(handle, link, email.formatAmount(amount, cp.tokenId), days)
        .catch((e: unknown) => {
          console.warn("[email] claim email failed:", String(e).slice(0, 200));
        });
    }
    res.json({ ok: true, id });
  } catch (e) {
    res.status(500).json({ error: "invite_record_failed", detail: String(e) });
  }
});

app.get("/invites", requireAuth, async (req: Request, res: Response) => {
  const userId = (req as Request & { userId?: string }).userId!;
  const items = await invite.listInvitesForSender(userId);
  res.json({ items });
});

// Called from frontend/src/lib/invite_claim.ts's claimInvite, right after the
// custody-forward (TX B) transfer succeeds, so the sender's invite list stops
// showing it as pending without waiting on the separate /notes/mark-claimed
// call Inbox.tsx also makes afterward.
app.post("/invite/mark-claimed", requireAuth, async (req: Request, res: Response) => {
  const userId = (req as Request & { userId?: string }).userId!;
  const { inviteId } = req.body as { inviteId?: string };
  if (!inviteId) return void badRequest(res, "inviteId required");
  const ok = await store.markInviteClaimedIfOwned(userId, inviteId);
  if (!ok) return void res.status(404).json({ error: "not_yours_or_missing" });
  res.json({ ok: true });
});

// ── /notes/mark-claimed: caller-owned note only (writes are RLS-locked) ───────

app.post("/notes/mark-claimed", requireAuth, async (req: Request, res: Response) => {
  const userId = (req as Request & { userId?: string }).userId!;
  const { noteId } = req.body as { noteId?: string };
  if (!noteId) return void badRequest(res, "noteId required");
  const ok = await store.markNoteClaimedIfOwned(userId, noteId);
  if (!ok) return void res.status(404).json({ error: "not_yours_or_missing" });
  res.json({ ok: true });
});

// ── /notes: deliver an encrypted inbox note (M4) ──────────────────────────────
// notes INSERT is RLS-locked to the service role, so browsers deliver through
// here instead of inserting directly (which let anyone spam any inbox). We
// validate the ciphertext shape, require the recipient to be a registered
// Bullet key, and rate-limit. No auth: an anonymous sender may still deliver to
// a registered recipient's inbox, but only to real keys and not in bulk.
const HEX_RE = /^[0-9a-f]+$/;
const NONCE_RE = /^[0-9a-f]{48}$/; // 24-byte nacl.box nonce

app.post("/notes", rateLimit(60, 10 * 60 * 1000), async (req: Request, res: Response) => {
  const { recipientPubkey, ephemeralPubkey, nonce, ciphertext } = req.body as {
    recipientPubkey?: string;
    ephemeralPubkey?: string;
    nonce?: string;
    ciphertext?: string;
  };
  if (!recipientPubkey || !ZEEKPAY_KEY_RE.test(recipientPubkey))
    return void badRequest(res, "recipientPubkey must be 64-char lowercase hex");
  if (!ephemeralPubkey || !ZEEKPAY_KEY_RE.test(ephemeralPubkey))
    return void badRequest(res, "ephemeralPubkey must be 64-char lowercase hex");
  if (!nonce || !NONCE_RE.test(nonce))
    return void badRequest(res, "nonce must be 48-char lowercase hex");
  if (!ciphertext || !HEX_RE.test(ciphertext) || ciphertext.length > 8192)
    return void badRequest(res, "ciphertext must be lowercase hex (<= 8192 chars)");

  if (!(await store.pubkeyIsRegistered(recipientPubkey)))
    return void res.status(404).json({ error: "recipient_not_registered" });

  const ok = await store.insertNote({
    recipient_pubkey: recipientPubkey,
    ephemeral_pubkey: ephemeralPubkey,
    nonce,
    ciphertext,
  });
  if (!ok) return void res.status(500).json({ error: "note_insert_failed" });
  res.json({ ok: true });
});

// ── /activity: user's own send + claim history ───────────────────────────────

app.post("/activity", requireAuth, async (req: Request, res: Response) => {
  const userId = (req as Request & { userId?: string }).userId!;
  const { type, amount, txHash, handle, tokenId, noteId } = req.body as {
    type?: string;
    amount?: number;
    txHash?: string;
    handle?: string;
    tokenId?: number;
    noteId?: string;
  };
  const VALID_TYPES: store.ActivityType[] = ["send", "claim", "fund", "withdraw"];
  if (!VALID_TYPES.includes(type as store.ActivityType))
    return void badRequest(res, "type must be send, claim, fund, or withdraw");
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0)
    return void badRequest(res, "amount must be a positive integer (stroops)");
  if (noteId !== undefined && !UUID_RE.test(noteId))
    return void badRequest(res, "noteId must be a uuid");

  const ok = await store.insertActivity(userId, {
    type: type as store.ActivityType,
    amount,
    token_id: typeof tokenId === "number" ? tokenId : 0,
    tx_hash: txHash,
    handle: type === "send" ? handle : undefined,
    // Dropped for sends by insertActivity: a note id on a send row would link
    // the sender to the recipient's note.
    note_id: noteId,
  });
  if (!ok) return void res.status(500).json({ error: "activity_insert_failed" });
  res.json({ ok: true });
});

app.get("/activity", requireAuth, async (req: Request, res: Response) => {
  const userId = (req as Request & { userId?: string }).userId!;
  const items = await store.listActivity(userId);
  res.json({ items });
});

// ── /commitment ───────────────────────────────────────────────────────────────

// NOTE: the old POST /commitment endpoint was removed. The commitment is now
// computed entirely in the browser (frontend/src/lib/commitment.ts) so the
// claim secret never reaches the backend. The Merkle tree is populated only by
// the deposit indexer from confirmed on-chain deposits (see indexer.ts, C1).

// ── /path: return Merkle path for a known commitment (browser-side prover) ────

app.get("/path", (req: Request, res: Response) => {
  const c = String(req.query.commitment ?? "").trim();
  if (!c) return void badRequest(res, "commitment query param required");
  const leafIndex = leaves.indexOf(c);
  if (leafIndex === -1) {
    return void res
      .status(404)
      .json({ error: "unknown_commitment", detail: "commitment not in tree" });
  }
  try {
    const p = tree.pathFor(leafIndex);
    res.json({
      root: p.root,
      pathElements: p.pathElements,
      pathIndices: p.pathIndices,
    });
  } catch (e) {
    res.status(400).json({ error: "path_failed", detail: String(e) });
  }
});

// ── /admin/reindex: force the indexer to rescan from a ledger (recovery) ──────
// Re-inserts any on-chain deposits missing from the tree (e.g. after an
// ephemeral-host wipe before Postgres persistence). Guarded by a shared secret.
const INDEXER_ADMIN_TOKEN = process.env.INDEXER_ADMIN_TOKEN ?? "";
app.post("/admin/reindex", async (req: Request, res: Response) => {
  if (!INDEXER_ADMIN_TOKEN || req.header("x-admin-token") !== INDEXER_ADMIN_TOKEN)
    return void res.status(401).json({ error: "unauthorized" });
  const { fromLedger } = req.body as { fromLedger?: number };
  if (typeof fromLedger !== "number" || fromLedger < 0)
    return void badRequest(res, "fromLedger (non-negative number) required");
  try {
    const result = await indexer.reprocessFrom(fromLedger);
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(500).json({ error: "reindex_failed", detail: String(e).slice(0, 400) });
  }
});

// ── start ─────────────────────────────────────────────────────────────────────

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  app.listen(PORT, () => {
    console.log(`[resolver] listening on http://localhost:${PORT}`);
    // The deposit indexer is the sole writer of the Merkle tree (see C1 in
    // indexer.ts): it inserts leaves only for confirmed on-chain deposits.
    indexer.start();
  });
}

export { app };
