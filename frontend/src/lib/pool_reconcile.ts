// Reconcile the local pool wallet with the chain. Needs no Bullet key, only
// read access to the chain and the indexer (plus the notes endpoint to retry
// deliveries), so /send can run it on mount as well as /pool.
//
//   pending or failed note, leaf now indexed  -> ready (with its leaf index)
//   pending note, no leaf after the window     -> failed (its tx never landed)
//   outgoing in-flight, recipient leaf indexed -> landed, source spent
//   outgoing in-flight past the window         -> source released to ready if
//                                                 its nullifier is unused
//   outgoing landed                            -> deliver; delivered on success
//
// The window is far longer than any tx can stay valid: every tx is built with
// a 60 s time bound after its notes are persisted, so once the window passes
// with no leaf, the tx can no longer land. A failed note is still rechecked,
// so an indexer outage only delays, never loses, a note.

import type { ClaimPayload } from "./claim_link";
import { leafIndexFromPathIndices, noteCommitment, type PoolNote } from "./pool_note";
import {
  listNotes,
  listOutgoing,
  updateNote,
  updateOutgoing,
  type OutgoingSend,
} from "./pool_wallet";

/** How long a tx may stay unresolved before it is treated as never landing. */
export const IN_FLIGHT_EXPIRY_MS = 15 * 60_000;
/** How long an in-flight send is still watched for its recipient leaf. */
export const OUTGOING_WATCH_MS = 7 * 24 * 60 * 60_000;

export interface ReconcileDeps {
  /** The note's Merkle path indices if the indexer has placed it, else null. */
  getPathIndices: (commitment: string) => Promise<readonly number[] | null>;
  /** Whether the note's nullifier is already recorded on-chain. */
  isSpent: (note: PoolNote) => Promise<boolean>;
  /** Encrypt `payload` to `pubKeyHex` and store it in the registry. */
  postNote: (payload: ClaimPayload, pubKeyHex: string) => Promise<void>;
  now?: () => number;
}

export interface ReconcileResult {
  promoted: number;
  failed: number;
  released: number;
  delivered: number;
  /** Landed sends whose delivery is still pending after this pass. */
  undelivered: number;
}

/** What the recipient receives: their note, without the sender-only fields. */
export function deliveryPayload(o: OutgoingSend): ClaimPayload {
  return {
    kind: "pool",
    secret: o.recipientNote.secret,
    recipientDigest: o.recipientNote.recipientDigest,
    amount: Number(o.recipientNote.value),
    tokenId: o.recipientNote.tokenId,
    recipientHandle: o.recipientHandle,
  };
}

/** The sender's own encrypted backup of a note made for someone else. */
export function outgoingBackupPayload(o: OutgoingSend): ClaimPayload {
  return { ...deliveryPayload(o), deliverTo: o.recipientPubKeyHex };
}

const ageMs = (iso: string, now: number) => now - Date.parse(iso);

/** Any note or delivery still waiting on the chain or the inbox. */
export function hasUnsettled(address: string): boolean {
  return (
    listNotes(address).some((s) => s.status === "pending" || s.status === "sending") ||
    listOutgoing(address).some((o) => o.state === "in-flight" || o.state === "landed")
  );
}

export async function reconcilePool(
  address: string,
  deps: ReconcileDeps
): Promise<ReconcileResult> {
  const now = (deps.now ?? Date.now)();
  const r: ReconcileResult = { promoted: 0, failed: 0, released: 0, delivered: 0, undelivered: 0 };

  // 1. Outgoing sends whose outcome is unknown.
  for (const o of listOutgoing(address)) {
    if (o.state !== "in-flight") continue;
    const age = ageMs(o.startedAt, now);
    if (await deps.getPathIndices(noteCommitment(o.recipientNote))) {
      updateOutgoing(address, o.recipientNote.secret, { state: "landed" });
      if (o.sourceSecret) {
        updateNote(address, o.sourceSecret, { status: "spent", spentTx: o.txHash });
      }
      continue;
    }
    if (age <= IN_FLIGHT_EXPIRY_MS) continue;
    const source = o.sourceSecret
      ? listNotes(address).find((s) => s.note.secret === o.sourceSecret)
      : undefined;
    if (source?.status === "sending") {
      if (await deps.isSpent(source.note)) {
        // Spent, but not by a send whose recipient leaf we can see yet.
        updateNote(address, source.note.secret, { status: "spent" });
      } else {
        updateNote(address, source.note.secret, { status: "ready" });
        r.released++;
      }
      // Decided: this send's source has been released or marked spent, so the
      // record is finished whatever the chain shows later. It has to leave
      // in-flight here. A released note can be picked by a NEW send, and if
      // this record were still in-flight, the branch above would fire again on
      // that later send's "sending" source and unlock it mid-flight.
      updateOutgoing(address, o.recipientNote.secret, { state: "dead" });
      continue;
    }
    // No local source to decide from (a record restored on a fresh browser).
    // Keep watching for the recipient leaf until the window closes.
    if (age > OUTGOING_WATCH_MS) updateOutgoing(address, o.recipientNote.secret, { state: "dead" });
  }

  // 2. Notes waiting for their leaf.
  for (const s of listNotes(address)) {
    if (s.status !== "pending" && s.status !== "failed") continue;
    const idx = await deps.getPathIndices(noteCommitment(s.note));
    if (idx) {
      updateNote(address, s.note.secret, {
        status: "ready",
        leafIndex: leafIndexFromPathIndices(idx),
      });
      r.promoted++;
    } else if (s.status === "pending" && ageMs(s.createdAt, now) > IN_FLIGHT_EXPIRY_MS) {
      updateNote(address, s.note.secret, { status: "failed" });
      r.failed++;
    }
  }

  // 3. Deliveries for sends that landed.
  for (const o of listOutgoing(address)) {
    if (o.state !== "landed") continue;
    try {
      await deps.postNote(deliveryPayload(o), o.recipientPubKeyHex);
      updateOutgoing(address, o.recipientNote.secret, { state: "delivered" });
      r.delivered++;
    } catch {
      r.undelivered++;
    }
  }
  return r;
}
