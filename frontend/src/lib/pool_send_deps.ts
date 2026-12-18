// Real I/O for poolSend and pool reconciliation, shared by /send and /pool. Not
// unit-tested: it only wires the already-tested pieces together.

import { deriveStealthDigest } from "./stealth";
import { transferNote } from "./pool_ops";
import { postNote } from "./notes";
import { isNullifierUsed } from "./nullifier";
import { noteNullifier } from "./pool_note";
import { fetchPath, frHex } from "./pool_path";
import { hasUnsettled, reconcilePool, type ReconcileDeps } from "./pool_reconcile";
import type { PoolSendDeps } from "./pool_send";

type SignTx = (xdr: string) => Promise<string>;

export function realPoolSendDeps(
  address: string,
  signTx: SignTx,
  onStatus?: (s: string) => void
): PoolSendDeps {
  return {
    postNote,
    transfer: (source, recipientNote, changeNote) =>
      transferNote(address, source, recipientNote, changeNote, signTx, onStatus),
    digestFor: (pub) => deriveStealthDigest(pub).recipientDigest,
  };
}

export function realReconcileDeps(address: string): ReconcileDeps {
  return {
    getPathIndices: async (c) => (await fetchPath(c))?.pathIndices ?? null,
    isSpent: (n) => isNullifierUsed(address, frHex(noteNullifier(n))),
    postNote,
  };
}

/**
 * Reconcile now, then again every `intervalMs` while anything is still
 * pending or undelivered, up to `maxRuns` passes. Calls `onChange` after each
 * pass. Returns a stop function.
 */
export function watchPool(
  address: string,
  onChange: () => void,
  intervalMs = 10_000,
  maxRuns = 18
): () => void {
  let stopped = false;
  let runs = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    runs++;
    try {
      await reconcilePool(address, realReconcileDeps(address));
    } catch {
      // Network hiccup: the next pass or the next visit retries.
    }
    if (stopped) return;
    onChange();
    if (runs < maxRuns && hasUnsettled(address)) timer = setTimeout(tick, intervalMs);
  };
  void tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
