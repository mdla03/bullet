// What to do when withdrawNote throws. A withdrawal has no outgoing record, so
// its note stays "ready" until the chain says otherwise.

import type { PoolNote } from "./pool_note";
import { updateNote } from "./pool_wallet";
import { TxOutcomeUnknown } from "./tx_submit";

export const WITHDRAW_UNCONFIRMED =
  "The network has not confirmed this withdrawal yet. Press Refresh in a few minutes before trying again.";
export const WITHDRAW_ALREADY_LEFT = "These funds have already left your private balance.";

/** Settle `note` after a failed withdrawal and return the message to show. On a
 *  definite error, a note whose nullifier is used on-chain is marked spent: an
 *  earlier withdrawal landed. If that check fails too, the original error wins. */
export async function settleWithdrawError(
  address: string,
  note: PoolNote,
  error: unknown,
  isSpent: (note: PoolNote) => Promise<boolean>
): Promise<string> {
  if (error instanceof TxOutcomeUnknown) return WITHDRAW_UNCONFIRMED;
  const original = error instanceof Error ? error.message : String(error);
  try {
    if (!(await isSpent(note))) return original;
  } catch {
    return original;
  }
  updateNote(address, note.secret, { status: "spent" });
  return WITHDRAW_ALREADY_LEFT;
}
