// Recovery of the owner's own pool notes.
//
// Self-owned notes (shield deposits, change from a send) are also posted,
// encrypted to the owner's own Bullet key, as kind "pool" rows in the notes
// registry. They are recoverable from the Freighter signature alone, with no
// localStorage. Recovery re-imports them, deduped by commitment, and sets each
// note's status from chain state rather than trusting the backup:
//   nullifier already used  -> spent
//   indexer has the leaf    -> ready (with its leaf index)
//   neither                 -> pending (funding tx unconfirmed or still settling)
// A note already held locally is not re-imported, but its status is still
// reconciled: pending or failed with a leaf now indexed -> ready. A failed note
// with no leaf stays failed, so a deposit that never landed is not resurrected
// from its registry backup.
//
// A backup carrying `deliverTo` is a note this owner made for someone else. It
// is restored as an outgoing delivery (see pool_reconcile.ts), never as the
// owner's balance. Whether it was already delivered is not recorded anywhere
// recoverable, so on a fresh browser it may be delivered a second time; the
// recipient's wallet dedupes by commitment and the note has one nullifier.

import type { ClaimPayload } from "./claim_link";
import { leafIndexFromPathIndices, noteCommitment, type PoolNote } from "./pool_note";
import {
  addNote,
  addOutgoing,
  listNotes,
  listOutgoing,
  updateNote,
} from "./pool_wallet";

export interface RecoverDeps {
  /** Decrypted registry payloads addressed to the owner's key. */
  fetchPayloads: () => Promise<ClaimPayload[]>;
  /** Whether the note's nullifier is already recorded on-chain. */
  isSpent: (note: PoolNote) => Promise<boolean>;
  /** The note's Merkle path indices if the indexer has placed it, else null. */
  getPathIndices: (commitment: string) => Promise<readonly number[] | null>;
  now?: () => string;
}

export interface RecoverResult {
  added: number;
  markedSpent: number;
}

/** The backup payload for a note the owner created for themselves. */
export function selfNotePayload(note: PoolNote): ClaimPayload {
  return {
    kind: "pool",
    secret: note.secret,
    recipientDigest: note.recipientDigest,
    amount: Number(note.value),
    tokenId: note.tokenId,
    leafIndex: note.leafIndex,
  };
}

function payloadToNote(p: ClaimPayload): PoolNote {
  return {
    secret: p.secret,
    recipientDigest: p.recipientDigest,
    value: BigInt(p.amount),
    tokenId: p.tokenId ?? 0,
    leafIndex: p.leafIndex,
  };
}

/** Import registry pool notes into the local wallet and reconcile status with
 *  chain state. Idempotent: running it twice adds nothing the second time. */
export async function recoverPoolNotes(
  address: string,
  deps: RecoverDeps
): Promise<RecoverResult> {
  const now = deps.now ?? (() => new Date().toISOString());
  let added = 0;
  let markedSpent = 0;

  // Started now, awaited after the spent check below. The async wrapper turns a
  // synchronous throw into a rejection, and the no-op catch keeps an early
  // rejection from being reported as unhandled. The await still throws it.
  const payloads = (async () => deps.fetchPayloads())();
  payloads.catch(() => {});

  // Notes already held locally may have been spent, here or from another
  // device. Checked before the registry result is used so an outage there
  // cannot leave a spent note showing as ready.
  for (const s of listNotes(address)) {
    if (s.status === "spent") continue;
    if (await deps.isSpent(s.note)) {
      updateNote(address, s.note.secret, { status: "spent" });
      markedSpent++;
    }
  }

  const held = new Set(listNotes(address).map((s) => noteCommitment(s.note)));
  const sending = new Set(listOutgoing(address).map((o) => noteCommitment(o.recipientNote)));

  for (const p of await payloads) {
    if (p.kind !== "pool") continue;
    const note = payloadToNote(p);
    if (p.deliverTo) {
      const c = noteCommitment(note);
      if (sending.has(c)) continue;
      sending.add(c);
      addOutgoing(address, {
        recipientNote: note,
        recipientPubKeyHex: p.deliverTo,
        recipientHandle: p.recipientHandle,
        state: "in-flight",
        startedAt: now(),
      });
      continue;
    }
    const commitment = noteCommitment(note);
    if (held.has(commitment)) continue;
    held.add(commitment);

    if (await deps.isSpent(note)) {
      addNote(address, { note, status: "spent", createdAt: now() });
      markedSpent++;
    } else {
      const idx = await deps.getPathIndices(commitment);
      if (idx) {
        addNote(address, {
          note: { ...note, leafIndex: leafIndexFromPathIndices(idx) },
          status: "ready",
          createdAt: now(),
        });
      } else {
        addNote(address, { note, status: "pending", createdAt: now() });
      }
    }
    added++;
  }

  // Notes already held locally may have been placed by the indexer since they
  // were stored.
  for (const s of listNotes(address)) {
    if (s.status !== "pending" && s.status !== "failed") continue;
    const idx = await deps.getPathIndices(noteCommitment(s.note));
    if (idx) {
      updateNote(address, s.note.secret, {
        status: "ready",
        leafIndex: leafIndexFromPathIndices(idx),
      });
    }
  }
  return { added, markedSpent };
}
