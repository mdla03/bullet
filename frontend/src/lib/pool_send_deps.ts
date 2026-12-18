// Real I/O for poolSend, shared by /send and /pool. Not unit-tested: it only
// wires the already-tested pieces (pool_ops, notes, pool_wallet) together.

import { deriveStealthDigest } from "./stealth";
import { transferNote } from "./pool_ops";
import { postNote } from "./notes";
import { addNote, listNotes, updateNote } from "./pool_wallet";
import type { PoolSendDeps } from "./pool_send";

type SignTx = (xdr: string) => Promise<string>;

export function realPoolSendDeps(
  address: string,
  signTx: SignTx,
  onStatus?: (s: string) => void
): PoolSendDeps {
  return {
    listNotes: () => listNotes(address),
    addNote: (e) => addNote(address, e),
    updateNote: (secret, patch) => updateNote(address, secret, patch),
    postNote,
    transfer: (source, recipientDigest, value, ownerDigest) =>
      transferNote(address, source, recipientDigest, value, ownerDigest, signTx, onStatus),
    digestFor: (pub) => deriveStealthDigest(pub).recipientDigest,
  };
}
