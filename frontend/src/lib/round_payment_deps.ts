// Real I/O for payout round payments. Not unit-tested: it only wires the tested
// pieces in round_payment.ts to the network.

import { apiFetch, postActivity } from "./api";
import { depositNote, getDepositTx } from "./deposit";
import { postNote } from "./notes";
import { fetchPath } from "./pool_path";
import type { CheckDeps, Custody, PayDeps } from "./round_payment";
import { roundStore } from "./round_store";

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await apiFetch(path, { method: "POST", body: JSON.stringify(body) });
  const json = (await res.json().catch(() => ({}))) as T & { detail?: string };
  if (!res.ok) throw new Error(json.detail ?? `The server answered ${res.status}.`);
  return json;
}

export const realCheckDeps: CheckDeps = {
  store: roundStore,
  postNote,
  commitInvite: async (r, { custodyStellarAddress, custodySecret }) => {
    await post("/invite/commit", {
      handle: r.handle,
      amount: r.payload.amount,
      claimPayload: r.payload,
      custodyStellarAddress,
      custodySecret,
      expiresInDays: 30,
    });
  },
  onPaid: (r) => {
    postActivity({
      type: "send",
      amount: r.payload.amount,
      tokenId: r.payload.tokenId,
      txHash: r.tx?.hash,
      handle: r.handle,
    });
    window.dispatchEvent(new Event("bullet:send-complete"));
  },
  getTx: getDepositTx,
  isIndexed: async (commitment) => (await fetchPath(commitment)) !== null,
};

export function realPayDeps(address: string, signTx: PayDeps["signTx"]): PayDeps {
  return {
    ...realCheckDeps,
    contractId: process.env.NEXT_PUBLIC_CONTRACT_ID ?? "",
    prepareInvite: () => post<Custody>("/invite/prepare", {}),
    signTx,
    deposit: (commitment, amount, sign, tokenId, onSubmitting) =>
      depositNote(address, commitment, amount, sign, tokenId, onSubmitting),
  };
}
