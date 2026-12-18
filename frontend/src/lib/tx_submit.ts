// Submit a signed Soroban tx and wait for its final status, telling a DEFINITE
// failure apart from an UNKNOWN outcome.
//
// Money flows that persist note secrets before submitting need this split: on a
// definite failure the tx can never land, so its output notes can be discarded
// and its input released; on an unknown outcome (poll ran out, network error
// mid-submit) the tx may still land, so everything must stay put until chain
// reconciliation decides.

/** The tx may or may not land. Keep its notes; reconcile against the chain. */
export class TxOutcomeUnknown extends Error {
  constructor(
    message: string,
    /** The tx hash, when the network returned one before the outcome was lost. */
    readonly hash?: string
  ) {
    super(message);
    this.name = "TxOutcomeUnknown";
  }
}

/** The slice of rpc.Server this needs, so it can be tested without a network. */
export interface SubmitRpc<T> {
  sendTransaction(tx: T): Promise<{ status: string; hash: string; errorResult?: unknown }>;
  pollTransaction(hash: string, opts: { attempts: number }): Promise<{ status: string }>;
}

/**
 * Send `signedTx` and poll it to a final status. Returns the hash on SUCCESS.
 * Throws a plain Error when the tx is definitely dead (rejected at submit, or
 * FAILED on-chain) and TxOutcomeUnknown when it might still land.
 */
export async function sendAndConfirm<T>(
  rpc: SubmitRpc<T>,
  signedTx: T,
  label: string
): Promise<string> {
  let sent: { status: string; hash: string; errorResult?: unknown };
  try {
    sent = await rpc.sendTransaction(signedTx);
  } catch (e) {
    // The request may have reached the network before the error.
    throw new TxOutcomeUnknown(
      `${label}: submission outcome unknown (${e instanceof Error ? e.message : String(e)})`
    );
  }
  if (sent.status === "ERROR") {
    throw new Error(`${label} failed: ${JSON.stringify(sent.errorResult)}`);
  }
  let final: { status: string };
  try {
    final = await rpc.pollTransaction(sent.hash, { attempts: 30 });
  } catch (e) {
    throw new TxOutcomeUnknown(
      `${label}: confirmation outcome unknown (${e instanceof Error ? e.message : String(e)})`,
      sent.hash
    );
  }
  if (final.status === "SUCCESS") return sent.hash;
  if (final.status === "FAILED") {
    throw new Error(`${label} tx ended with status: FAILED`);
  }
  // NOT_FOUND after polling: still in flight or dropped. Not decidable here.
  throw new TxOutcomeUnknown(`${label} not confirmed yet (status: ${final.status})`, sent.hash);
}
