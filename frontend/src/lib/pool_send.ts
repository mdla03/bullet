// Hidden-amount send: pay a registered recipient from funds already in the pool.
//
// One implementation shared by /send ("Hide the amount") and the /pool screen.
// All I/O is injected so the ordering guarantees can be unit-tested.
//
// This never deposits. A deposit followed at once by a transfer lets an observer
// match the two and read the amount, so funding is a separate, earlier step
// (the Shield button on /pool). If no single ready note covers the amount,
// poolSend throws NoCoveringNote before doing any I/O.
//
//   1. The in-pool transfer pays the recipient. Nothing of the amount is
//      on-chain for this step.
//   2. The recipient's note is delivered through the encrypted inbox, only
//      after the transfer settled. A change note is backed up best effort.
//
// A transfer spends one input note, so "covers" means one ready note of the
// right token with value >= amount.

import type { ClaimPayload } from "./claim_link";
import type { PoolNote } from "./pool_note";
import { selfNotePayload } from "./pool_recover";
import type { StoredNote } from "./pool_wallet";

export type PoolSendStep = "preparing" | "proving" | "delivering";

export class NoCoveringNote extends Error {
  constructor() {
    super("No single note in your pool covers this amount. Add funds to the pool first.");
    this.name = "NoCoveringNote";
  }
}

export interface PoolTransferResult {
  txHash: string;
  recipientNote: PoolNote;
  changeNote?: PoolNote;
}

export interface PoolSendDeps {
  /** Notes in the local pool wallet for the connected address. */
  listNotes: () => StoredNote[];
  addNote: (entry: StoredNote) => void;
  updateNote: (secret: string, patch: Partial<Omit<StoredNote, "note">>) => void;
  /** Encrypt `payload` to `pubKeyHex` and store it in the registry. */
  postNote: (payload: ClaimPayload, pubKeyHex: string) => Promise<void>;
  /** Spend `source` into a recipient note and a change note. Waits for the
   *  source to be spendable. */
  transfer: (
    source: PoolNote,
    recipientDigest: string,
    value: bigint,
    ownerDigest: string
  ) => Promise<PoolTransferResult>;
  /** Stealth recipient digest for a Bullet public key. */
  digestFor: (pubKeyHex: string) => string;
  now?: () => string;
}

export interface PoolSendInput {
  amount: bigint;
  tokenId: number;
  /** The sender's own Bullet public key (the change note is backed up to it). */
  ownerPubKeyHex: string;
  recipientPubKeyHex: string;
  recipientHandle: string;
  /** Spend this specific ready note. Omit to pick the smallest that covers. */
  sourceSecret?: string;
}

export interface PoolSendResult {
  txHash: string;
  /** Set when the change note could not be backed up. */
  changeBackupFailed: boolean;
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
  input: PoolSendInput,
  deps: PoolSendDeps,
  onStep?: (step: PoolSendStep) => void
): Promise<PoolSendResult> {
  const { amount, tokenId } = input;
  if (amount <= 0n) throw new Error("Enter an amount.");
  const now = deps.now ?? (() => new Date().toISOString());
  const ownerDigest = deps.digestFor(input.ownerPubKeyHex);
  const recipientDigest = deps.digestFor(input.recipientPubKeyHex);

  onStep?.("preparing");
  let source: PoolNote;
  if (input.sourceSecret !== undefined) {
    const picked = deps.listNotes().find((s) => s.note.secret === input.sourceSecret);
    if (!picked || picked.status !== "ready") throw new Error("Pick a ready note to send from.");
    if (picked.note.value < amount) throw new Error("Amount exceeds the note.");
    source = picked.note;
  } else {
    const covering = pickSource(deps.listNotes(), tokenId, amount);
    if (!covering) throw new NoCoveringNote();
    source = covering.note;
  }

  onStep?.("proving");
  const { txHash, recipientNote, changeNote } = await deps.transfer(
    source,
    recipientDigest,
    amount,
    ownerDigest
  );

  // Consume the source and keep the change before delivery, so a delivery
  // failure cannot double-count the spent note locally.
  deps.updateNote(source.secret, { status: "spent", spentTx: txHash });
  let changeBackupFailed = false;
  if (changeNote) {
    deps.addNote({ note: changeNote, status: "pending", fundedTx: txHash, createdAt: now() });
    try {
      await deps.postNote(selfNotePayload(changeNote), input.ownerPubKeyHex);
    } catch {
      changeBackupFailed = true;
    }
  }

  onStep?.("delivering");
  await deps.postNote(
    {
      kind: "pool",
      secret: recipientNote.secret,
      recipientDigest: recipientNote.recipientDigest,
      amount: Number(recipientNote.value),
      tokenId: recipientNote.tokenId,
      recipientHandle: input.recipientHandle,
    },
    input.recipientPubKeyHex
  );

  return { txHash, changeBackupFailed };
}
