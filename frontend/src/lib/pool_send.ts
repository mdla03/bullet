// Hidden-amount send: pay a registered recipient from funds already in the pool.
//
// One implementation shared by /send ("Hide the amount") and the /pool screen.
// Network I/O is injected so the ordering guarantees can be unit-tested; local
// state goes through pool_wallet.
//
// This never deposits. A deposit followed at once by a transfer lets an observer
// match the two and read the amount, so funding is a separate, earlier step
// (Add funds on /pool). If no single ready note covers the amount, poolSend
// throws NoCoveringNote before doing any I/O.
//
// Order, chosen so no secret is ever only in memory while money moves:
//   1. Create both output notes and persist them locally: the change note as a
//      pending note, the recipient note as an in-flight outgoing send. The
//      source is marked "sending" so it is not offered again.
//   2. Back both up to the registry, encrypted to the sender's own key. If
//      this fails nothing has been submitted, so the send is rolled back.
//   3. Submit the transfer. Definite failure: roll back. Unknown outcome: keep
//      everything; pool_reconcile.ts settles it against the chain.
//   4. Deliver the recipient's note to their inbox. A failure here is NOT a
//      failed send: the money moved. The outgoing record stays "landed" and
//      reconciliation retries delivery on the next unlock or refresh.
//
// A transfer spends one input note, so "covers" means one ready note of the
// right token with value >= amount.

import type { ClaimPayload } from "./claim_link";
import { newNote, type PoolNote } from "./pool_note";
import { deliveryPayload, outgoingBackupPayload } from "./pool_reconcile";
import { selfNotePayload } from "./pool_recover";
import {
  addNote,
  addOutgoing,
  listNotes,
  updateNote,
  updateOutgoing,
  type OutgoingSend,
  type StoredNote,
} from "./pool_wallet";
import { TxOutcomeUnknown } from "./tx_submit";

export type PoolSendStep = "preparing" | "proving" | "delivering";

export class NoCoveringNote extends Error {
  constructor() {
    super("No single note in your pool covers this amount. Add funds to the pool first.");
    this.name = "NoCoveringNote";
  }
}

/** The transfer was submitted but not confirmed. Nothing is lost: the notes
 *  are saved, and the send is settled and delivered when it lands. */
export class SendUnconfirmed extends Error {
  constructor() {
    super(
      "The network has not confirmed this payment yet. If it lands, your balance updates and the recipient gets it automatically."
    );
    this.name = "SendUnconfirmed";
  }
}

export interface PoolSendDeps {
  /** Encrypt `payload` to `pubKeyHex` and store it in the registry. */
  postNote: (payload: ClaimPayload, pubKeyHex: string) => Promise<void>;
  /** Spend `source` into the two given output notes. Waits for the source to
   *  be spendable. Returns the tx hash; throws TxOutcomeUnknown when the tx
   *  may still land. */
  transfer: (source: PoolNote, recipientNote: PoolNote, changeNote: PoolNote) => Promise<string>;
  /** Stealth recipient digest for a Bullet public key. */
  digestFor: (pubKeyHex: string) => string;
  makeNote?: (digest: string, value: bigint, tokenId: number) => PoolNote;
  now?: () => string;
}

export interface PoolSendInput {
  amount: bigint;
  tokenId: number;
  /** The sender's own Bullet public key (backups are encrypted to it). */
  ownerPubKeyHex: string;
  recipientPubKeyHex: string;
  recipientHandle: string;
  /** Spend this specific ready note. Omit to pick the smallest that covers. */
  sourceSecret?: string;
}

export interface PoolSendResult {
  txHash: string;
  /** False when the money moved but the inbox delivery has not gone through
   *  yet. It is retried automatically. */
  delivered: boolean;
}

function readyOf(notes: StoredNote[], tokenId: number): StoredNote[] {
  return notes.filter((s) => s.status === "ready" && s.note.tokenId === tokenId);
}

const byValue = (a: StoredNote, b: StoredNote) =>
  a.note.value < b.note.value ? -1 : a.note.value > b.note.value ? 1 : 0;

/** The largest single ready note of `tokenId`, or undefined. What a hidden send
 *  can spend at most. */
export function largestReady(notes: StoredNote[], tokenId: number): StoredNote | undefined {
  return readyOf(notes, tokenId).sort((a, b) => byValue(b, a))[0];
}

/** The smallest ready note of `tokenId` worth at least `amount`, or undefined. */
export function pickSource(
  notes: StoredNote[],
  tokenId: number,
  amount: bigint
): StoredNote | undefined {
  return readyOf(notes, tokenId)
    .filter((s) => s.note.value >= amount)
    .sort(byValue)[0];
}

export async function poolSend(
  address: string,
  input: PoolSendInput,
  deps: PoolSendDeps,
  onStep?: (step: PoolSendStep) => void
): Promise<PoolSendResult> {
  const { amount, tokenId } = input;
  if (amount <= 0n) throw new Error("Enter an amount.");
  const now = deps.now ?? (() => new Date().toISOString());
  const makeNote = deps.makeNote ?? newNote;

  onStep?.("preparing");
  let source: PoolNote;
  const notes = listNotes(address);
  if (input.sourceSecret !== undefined) {
    const picked = notes.find((s) => s.note.secret === input.sourceSecret);
    if (!picked || picked.status !== "ready") throw new Error("Pick a ready note to send from.");
    if (picked.note.value < amount) throw new Error("Amount exceeds the note.");
    source = picked.note;
  } else {
    const covering = pickSource(notes, tokenId, amount);
    if (!covering) throw new NoCoveringNote();
    source = covering.note;
  }

  // 1. Persist both outputs and lock the source before anything else.
  const recipientNote = makeNote(deps.digestFor(input.recipientPubKeyHex), amount, tokenId);
  const change = source.value - amount;
  const changeNote = makeNote(deps.digestFor(input.ownerPubKeyHex), change, tokenId);
  const startedAt = now();
  const outgoing: OutgoingSend = {
    recipientNote,
    recipientPubKeyHex: input.recipientPubKeyHex,
    recipientHandle: input.recipientHandle,
    sourceSecret: source.secret,
    state: "in-flight",
    startedAt,
  };
  updateNote(address, source.secret, { status: "sending" });
  if (change > 0n) addNote(address, { note: changeNote, status: "pending", createdAt: startedAt });
  addOutgoing(address, outgoing);

  // The tx definitely did not and will not land: undo step 1.
  const rollBack = () => {
    // Another tab or a refresh may have found the source spent on-chain.
    const current = listNotes(address).find((s) => s.note.secret === source.secret);
    if (current?.status === "sending") updateNote(address, source.secret, { status: "ready" });
    if (change > 0n) updateNote(address, changeNote.secret, { status: "failed" });
    updateOutgoing(address, recipientNote.secret, { state: "dead" });
  };

  // 2. Durable encrypted backups, still before any money moves.
  try {
    if (change > 0n) await deps.postNote(selfNotePayload(changeNote), input.ownerPubKeyHex);
    await deps.postNote(outgoingBackupPayload(outgoing), input.ownerPubKeyHex);
  } catch (e) {
    rollBack();
    throw e;
  }

  // 3. The transfer.
  onStep?.("proving");
  let txHash: string;
  try {
    txHash = await deps.transfer(source, recipientNote, changeNote);
  } catch (e) {
    if (e instanceof TxOutcomeUnknown) {
      if (e.hash) updateOutgoing(address, recipientNote.secret, { txHash: e.hash });
      throw new SendUnconfirmed();
    }
    rollBack();
    throw e;
  }
  updateNote(address, source.secret, { status: "spent", spentTx: txHash });
  if (change > 0n) updateNote(address, changeNote.secret, { fundedTx: txHash });
  updateOutgoing(address, recipientNote.secret, { state: "landed", txHash });

  // 4. Delivery. Retried by reconciliation if it fails now.
  onStep?.("delivering");
  try {
    await deps.postNote(deliveryPayload(outgoing), input.recipientPubKeyHex);
  } catch {
    return { txHash, delivered: false };
  }
  updateOutgoing(address, recipientNote.secret, { state: "delivered" });
  return { txHash, delivered: true };
}
