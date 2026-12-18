// A local wallet of the owner's shielded-pool notes, in localStorage, keyed by
// connected Stellar address.
//
// A pool note is a spendable balance: whoever holds its secret can spend it.
// Self-held notes (added funds, change from your sends) live here and are also
// backed up encrypted to your own Bullet key in the notes registry, so
// pool_recover.ts can restore them on a fresh browser. Delivering a note to
// someone ELSE goes through their encrypted inbox (see pool_send.ts).
//
// bigint does not survive JSON, so `value` is stored as a decimal string and
// rehydrated. serializeNote/deserializeNote are pure and tested.

import type { PoolNote } from "./pool_note";

/**
 * pending: created, not yet placed by the indexer (its tx is in flight or
 *          settling). Counts in the balance.
 * ready:   placed on-chain, spendable.
 * sending: the input of a send that is in flight. Not offered for another
 *          send and not counted (its change note already is). Reconciliation
 *          marks it spent, or releases it back to ready if the send never lands.
 * spent:   its nullifier is used.
 * failed:  its tx definitely failed, or never landed. Not counted. Promoted
 *          back to ready if the chain ever shows its leaf.
 */
export type NoteStatus = "pending" | "ready" | "sending" | "spent" | "failed";

/** Statuses that count toward the balance. */
export const COUNTED: readonly NoteStatus[] = ["pending", "ready"];

export interface StoredNote {
  note: PoolNote;
  status: NoteStatus;
  /** The deposit tx that created it (fund) or the transact that produced it. */
  fundedTx?: string;
  /** The transact that spent it (withdraw/transfer). */
  spentTx?: string;
  createdAt: string;
}

interface StoredNoteJson {
  secret: string;
  recipientDigest: string;
  value: string;
  tokenId: number;
  leafIndex?: number;
  status: NoteStatus;
  fundedTx?: string;
  spentTx?: string;
  createdAt: string;
}

const KEY_PREFIX = "bullet.pool.notes.";
const keyFor = (address: string) => KEY_PREFIX + address;

export function serializeNote(s: StoredNote): StoredNoteJson {
  return {
    secret: s.note.secret,
    recipientDigest: s.note.recipientDigest,
    value: s.note.value.toString(),
    tokenId: s.note.tokenId,
    leafIndex: s.note.leafIndex,
    status: s.status,
    fundedTx: s.fundedTx,
    spentTx: s.spentTx,
    createdAt: s.createdAt,
  };
}

export function deserializeNote(j: StoredNoteJson): StoredNote {
  return {
    note: {
      secret: j.secret,
      recipientDigest: j.recipientDigest,
      value: BigInt(j.value),
      tokenId: j.tokenId,
      leafIndex: j.leafIndex,
    },
    status: j.status,
    fundedTx: j.fundedTx,
    spentTx: j.spentTx,
    createdAt: j.createdAt,
  };
}

function read(address: string): StoredNote[] {
  try {
    const raw = localStorage.getItem(keyFor(address));
    if (!raw) return [];
    return (JSON.parse(raw) as StoredNoteJson[]).map(deserializeNote);
  } catch {
    return [];
  }
}

function write(address: string, notes: StoredNote[]): void {
  localStorage.setItem(keyFor(address), JSON.stringify(notes.map(serializeNote)));
}

export function listNotes(address: string): StoredNote[] {
  return read(address);
}

/** Balance per token id: ready notes plus pending ones still arriving. */
export function balanceByToken(address: string): Record<number, bigint> {
  const out: Record<number, bigint> = {};
  for (const s of read(address)) {
    if (!COUNTED.includes(s.status)) continue;
    out[s.note.tokenId] = (out[s.note.tokenId] ?? 0n) + s.note.value;
  }
  return out;
}

export function addNote(address: string, entry: StoredNote): void {
  write(address, [...read(address), entry]);
}

/** Patch the stored note whose secret matches, e.g. to mark it spent. Secret is
 *  the stable identity: the commitment can be recomputed from it, and two notes
 *  never share one. */
export function updateNote(
  address: string,
  secret: string,
  patch: Partial<Omit<StoredNote, "note">> & { leafIndex?: number }
): void {
  const notes = read(address).map((s) => {
    if (s.note.secret !== secret) return s;
    const { leafIndex, ...rest } = patch;
    return {
      ...s,
      ...rest,
      note: leafIndex === undefined ? s.note : { ...s.note, leafIndex },
    };
  });
  write(address, notes);
}

// ---- Outgoing sends ----
//
// A hidden send to someone else creates their note in this browser. Until it
// is delivered to their inbox, this record is the only copy of its secret, so
// it is written BEFORE the transfer is submitted and kept as a tombstone after
// delivery (so a registry re-import does not deliver it again).
//
//   in-flight: submitted (or about to be); outcome not yet known.
//   landed:    the transfer is on-chain; delivery pending or retrying.
//   delivered: posted to the recipient's inbox.
//   dead:      never landed. Kept so recovery does not re-add it.

export type OutgoingState = "in-flight" | "landed" | "delivered" | "dead";

export interface OutgoingSend {
  /** The recipient's note. Its secret is the record's identity. */
  recipientNote: PoolNote;
  recipientPubKeyHex: string;
  recipientHandle?: string;
  /** The local note this send spends, when it was sent from this device. */
  sourceSecret?: string;
  txHash?: string;
  state: OutgoingState;
  startedAt: string;
}

interface OutgoingJson extends Omit<OutgoingSend, "recipientNote"> {
  recipientNote: Omit<StoredNoteJson, "status" | "fundedTx" | "spentTx" | "createdAt">;
}

const OUT_PREFIX = "bullet.pool.outbox.";

function readOutgoing(address: string): OutgoingSend[] {
  try {
    const raw = localStorage.getItem(OUT_PREFIX + address);
    if (!raw) return [];
    return (JSON.parse(raw) as OutgoingJson[]).map((j) => ({
      ...j,
      recipientNote: { ...j.recipientNote, value: BigInt(j.recipientNote.value) },
    }));
  } catch {
    return [];
  }
}

function writeOutgoing(address: string, list: OutgoingSend[]): void {
  const json: OutgoingJson[] = list.map((o) => ({
    ...o,
    recipientNote: { ...o.recipientNote, value: o.recipientNote.value.toString() },
  }));
  localStorage.setItem(OUT_PREFIX + address, JSON.stringify(json));
}

export function listOutgoing(address: string): OutgoingSend[] {
  return readOutgoing(address);
}

export function addOutgoing(address: string, entry: OutgoingSend): void {
  writeOutgoing(address, [...readOutgoing(address), entry]);
}

/** Patch the outgoing record for the recipient note with this secret. */
export function updateOutgoing(
  address: string,
  recipientSecret: string,
  patch: Partial<Omit<OutgoingSend, "recipientNote">>
): void {
  writeOutgoing(
    address,
    readOutgoing(address).map((o) =>
      o.recipientNote.secret === recipientSecret ? { ...o, ...patch } : o
    )
  );
}
