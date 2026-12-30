// What to do when withdrawNote throws. A withdrawal has no outgoing record, so
// its note stays "ready" until the chain says otherwise.

import type { PoolNote } from "./pool_note";
import { updateNote } from "./pool_wallet";
import { TxOutcomeUnknown } from "./tx_submit";

export const WITHDRAW_UNCONFIRMED =
  "The network has not confirmed this withdrawal yet. Press Refresh in a few minutes before trying again.";
export const WITHDRAW_LANDED = "Your withdrawal went through.";
export const WITHDRAW_ALREADY_LEFT = "These funds have already left your private balance.";

// A tx is valid for 60 s and submitting already polls for about 30 s of that, so
// 30 s of re-checks covers the rest. After a lost submit reply (no polling) it
// covers only about half; a later landing is picked up by Refresh.
const RECHECKS = 6;
const RECHECK_MS = 5_000;

/** Settle `note` after a failed withdrawal and return the message to show. On a
 *  definite error, a note whose nullifier is used on-chain is marked spent: an
 *  earlier withdrawal landed. If that check fails too, the original error wins.
 *  On an unknown outcome the nullifier is re-checked for a short while. Unspent
 *  by then is not proof of failure, so the note stays ready as unconfirmed. */
export async function settleWithdrawError(
  address: string,
  note: PoolNote,
  error: unknown,
  isSpent: (note: PoolNote) => Promise<boolean>,
  sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
): Promise<string> {
  if (error instanceof TxOutcomeUnknown) {
    for (let i = 0; i <= RECHECKS; i++) {
      if (i > 0) await sleep(RECHECK_MS);
      if (await isSpent(note).catch(() => false)) {
        updateNote(address, note.secret, { status: "spent", spentTx: error.hash });
        return WITHDRAW_LANDED;
      }
    }
    return WITHDRAW_UNCONFIRMED;
  }
  const original = error instanceof Error ? error.message : String(error);
  try {
    if (!(await isSpent(note))) return original;
  } catch {
    return original;
  }
  updateNote(address, note.secret, { status: "spent" });
  return WITHDRAW_ALREADY_LEFT;
}
