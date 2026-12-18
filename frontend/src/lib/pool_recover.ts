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

import type { ClaimPayload } from "./claim_link";
import { leafIndexFromPathIndices, noteCommitment, type PoolNote } from "./pool_note";
import { addNote, listNotes, updateNote } from "./pool_wallet";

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
  const held = new Set(listNotes(address).map((s) => noteCommitment(s.note)));
  let added = 0;
  let markedSpent = 0;

  for (const p of await deps.fetchPayloads()) {
    if (p.kind !== "pool") continue;
    const note = payloadToNote(p);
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

  // Notes already held locally may have been spent from another device.
  for (const s of listNotes(address)) {
    if (s.status === "spent") continue;
    if (await deps.isSpent(s.note)) {
      updateNote(address, s.note.secret, { status: "spent" });
      markedSpent++;
    }
  }
  return { added, markedSpent };
}
