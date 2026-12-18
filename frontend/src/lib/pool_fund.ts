// Add funds to the private balance: deposit a fresh note owned by the sender.
//
// The note's secret is the money, so it is persisted locally and backed up
// (encrypted to the owner's own key) BEFORE the deposit is submitted. Then:
//   success          -> stays pending until the indexer places it (reconcile)
//   definite failure -> marked failed: not counted, never shown as arriving
//   unknown outcome  -> stays pending; pool_reconcile.ts decides from the chain

import type { ClaimPayload } from "./claim_link";
import { newNote, type PoolNote } from "./pool_note";
import { selfNotePayload } from "./pool_recover";
import { addNote, updateNote } from "./pool_wallet";
import { TxOutcomeUnknown } from "./tx_submit";

export interface PoolFundDeps {
  postNote: (payload: ClaimPayload, pubKeyHex: string) => Promise<void>;
  /** Deposit the note on-chain. Returns the tx hash; throws TxOutcomeUnknown
   *  when the deposit may still land. */
  deposit: (note: PoolNote) => Promise<string>;
  makeNote?: (digest: string, value: bigint, tokenId: number) => PoolNote;
  now?: () => string;
}

export async function poolFund(
  address: string,
  input: { amount: bigint; tokenId: number; ownerDigest: string; ownerPubKeyHex: string },
  deps: PoolFundDeps
): Promise<{ note: PoolNote; txHash: string }> {
  const note = (deps.makeNote ?? newNote)(input.ownerDigest, input.amount, input.tokenId);
  addNote(address, {
    note,
    status: "pending",
    createdAt: (deps.now ?? (() => new Date().toISOString()))(),
  });
  try {
    await deps.postNote(selfNotePayload(note), input.ownerPubKeyHex);
    const txHash = await deps.deposit(note);
    updateNote(address, note.secret, { fundedTx: txHash });
    return { note, txHash };
  } catch (e) {
    if (!(e instanceof TxOutcomeUnknown)) updateNote(address, note.secret, { status: "failed" });
    throw e;
  }
}
