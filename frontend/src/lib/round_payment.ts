// One payment of a payout round: save it, deposit it, deliver it.
//
// The contract has no refund, so a deposit whose secret is lost is stuck. The
// full claim payload is therefore written to localStorage BEFORE the deposit,
// keyed by sender address like the pool notes in pool_wallet.ts, and a record
// is never deleted. The browser may lose the last seconds of localStorage when
// it is killed, so before the wallet prompt the records are also written to disk
// through a DurableStore, and runExclusive restores from it. States:
//
//   sending:     saved. The deposit is being signed or submitted. Found on a
//                later visit, it is treated like unconfirmed.
//   sent:        deposited and delivered.
//   undelivered: deposited, not delivered. Delivery can be retried and the
//                claim link works. Never deposited again.
//   unconfirmed: may or may not have been deposited. Only checkPayment moves it.
//   undetermined: never confirmed, and the network history that could decide it
//                is gone. The secret and link are kept.
//   failed:      definitely not deposited. The only state that can be paid.

import { formatUnits, TOKENS } from "./amount";
import { humanizeChainError, isInsufficientBalance } from "./chain_errors";
import type { ClaimPayload } from "./claim_link";
import type { SubmittedTx } from "./deposit";
import type { DurableStore, SavedRecord } from "./round_store";
import { TxOutcomeUnknown } from "./tx_submit";

type ComputeCommitment = typeof import("./commitment").computeCommitment;

/** Loaded on use: the hash constants are 1.8 MB, too much for the page load. */
async function loadCrypto() {
  const [{ computeCommitment }, { randomFieldElement }, { computeRecipientDigest }, { deriveStealthDigest }] =
    await Promise.all([import("./commitment"), import("./pool_note"), import("./recipient"), import("./stealth")]);
  return { computeCommitment, randomFieldElement, computeRecipientDigest, deriveStealthDigest };
}

export type RecordStatus = "sending" | "sent" | "undelivered" | "unconfirmed" | "undetermined" | "failed";

export interface Custody {
  custodyStellarAddress: string;
  custodySecret: string;
}

export type Delivery =
  | { kind: "inbox"; pubKeyHex: string }
  | ({ kind: "invite" } & Custody)
  /** No Bullet key on file: only the claim link can reach them. */
  | { kind: "none" };

export interface PaymentRecord {
  /** The full claim payload, secret included. The secret is the record's id. */
  payload: ClaimPayload;
  /** Canonical handle, e.g. "github:some-dev". */
  handle: string;
  /** Registered recipients only. Matches one person across their handles. */
  address?: string;
  line: number;
  delivery: Delivery;
  status: RecordStatus;
  /** Saved before the wallet prompt, so it exists for every submitted deposit. */
  tx?: SubmittedTx;
  error?: string;
  createdAt: string;
  /** From an earlier round: no longer listed or matched against a new list. */
  archived?: boolean;
  /** Goes up with every change. Of two copies, the higher one is the later. */
  rev?: number;
}

// ---- Storage ----

const PREFIX = "bullet.round.";
const keyFor = (address: string) => PREFIX + address;

/** The payments of one wallet, completed with the on-disk copies in `saved`:
 *  either side may have missed the last changes before a crash. Throws when the
 *  localStorage data is unreadable. Treating it as empty would let the next save
 *  overwrite the only copy of those secrets. */
export function listRecords(address: string, saved: SavedRecord[] = []): PaymentRecord[] {
  const raw = localStorage.getItem(keyFor(address));
  let local: PaymentRecord[];
  try {
    local = raw ? JSON.parse(raw) : [];
  } catch {
    throw new Error("Saved payments in this browser could not be read. Nothing was sent.");
  }
  const onDisk = new Map(saved.flatMap((s) => (s.sender === address ? [[s.record.payload.secret, s.record]] : [])));
  const merged = local.map((r) => {
    const copy = onDisk.get(r.payload.secret);
    onDisk.delete(r.payload.secret);
    return copy && (copy.rev ?? 0) > (r.rev ?? 0) ? copy : r;
  });
  return [...merged, ...[...onDisk.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))];
}

/** A record as seen from the connected wallet. `sender` is set when another
 *  wallet made the payment. */
export type PriorPayment = PaymentRecord & { sender?: string };

/** Payments other wallets made from this browser, only to be matched against a
 *  list. Throws when a set is unreadable: it may name people already paid. */
export function listOtherRecords(address: string, saved: SavedRecord[] = []): PriorPayment[] {
  const senders = new Set(saved.map((s) => s.sender));
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)!;
    if (key.startsWith(PREFIX)) senders.add(key.slice(PREFIX.length));
  }
  senders.delete(address);
  return [...senders].flatMap((sender) => listRecords(sender, saved).map((r) => ({ ...r, sender })));
}

function write(address: string, records: PaymentRecord[]): void {
  try {
    localStorage.setItem(keyFor(address), JSON.stringify(records));
  } catch {
    throw new Error("This browser could not save the payment, so it was not sent.");
  }
}

const change = (r: PaymentRecord, patch: Partial<PaymentRecord>): PaymentRecord => ({
  ...r,
  ...patch,
  rev: (r.rev ?? 0) + 1,
});

function patchRecord(address: string, id: string, patch: Partial<PaymentRecord>): void {
  const records = listRecords(address);
  if (!records.some((r) => r.payload.secret === id))
    throw new Error("The saved payment is gone from this browser, so it was not sent.");
  write(
    address,
    records.map((r) => (r.payload.secret === id ? change(r, patch) : r))
  );
}

/** Record what already happened on-chain. If saving fails, the stored record
 *  still says "sending" and keeps its secret and hash, so a later check
 *  settles it. The truth is returned either way. */
async function settle(
  address: string,
  r: PaymentRecord,
  patch: Pick<PaymentRecord, "status" | "error">,
  { store }: DeliverDeps
): Promise<PaymentRecord> {
  try {
    patchRecord(address, r.payload.secret, patch);
    await store.save(address, listRecords(address));
  } catch {
    // See above.
  }
  return { ...r, ...patch };
}

/** Start a new round: people already paid can be paid again. Anything that may
 *  still need the user stays listed. */
export function archiveSettled(address: string): void {
  write(
    address,
    listRecords(address).map((r) =>
      !r.archived && (r.status === "sent" || r.status === "failed") ? change(r, { archived: true }) : r
    )
  );
}

// ---- Paying ----

export interface Payee {
  line: number;
  stroops: bigint;
  tokenId: number;
  handle: string;
  /** Registered recipients have an address, invites do not. */
  address?: string;
  pubKeyHex?: string;
}

export interface DeliverDeps {
  store: DurableStore;
  postNote: (payload: ClaimPayload, pubKeyHex: string) => Promise<void>;
  /** POST /invite/commit. Throws unless the server recorded the invite. */
  commitInvite: (record: PaymentRecord, custody: Custody) => Promise<void>;
  /** Called once a deposit is known to be on-chain, for the activity list. */
  onPaid: (record: PaymentRecord) => void;
}

export interface PayDeps extends CheckDeps {
  contractId: string;
  prepareInvite: () => Promise<Custody>;
  signTx: (xdr: string) => Promise<string>;
  /** Must await `onSubmitting` before the wallet prompt, and throw
   *  TxOutcomeUnknown when the deposit may still land. */
  deposit: (
    commitment: bigint,
    amount: bigint,
    signTx: (xdr: string) => Promise<string>,
    tokenId: number,
    onSubmitting: (tx: SubmittedTx) => Promise<void>
  ) => Promise<string>;
}

export interface PayResult {
  status: RecordStatus;
  record?: PaymentRecord;
  error?: string;
  /** The next row would hit the same problem, or must wait for this one. */
  stop?: boolean;
}

function message(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  return raw === "Failed to fetch" ? "Can't reach the server." : raw;
}

export async function payOne(
  address: string,
  payee: Payee,
  deps: PayDeps,
  load: typeof loadCrypto = loadCrypto
): Promise<PayResult> {
  let record: PaymentRecord;
  let computeCommitment: ComputeCommitment;
  // Loading and storage problems hit every row. A failed invite setup only hits this one.
  let stop = true;
  try {
    // Before anything is read, set up or saved, so a failed download leaves no
    // trace and nothing below waits on the network for code.
    const lib = await load();
    computeCommitment = lib.computeCommitment;
    // An invite that failed before its deposit left a funded, unused custody
    // account. Use it rather than spending the backend's funds on another.
    const spare = listRecords(address).find(
      (r) => !r.archived && r.status === "failed" && r.handle === payee.handle && r.delivery.kind === "invite"
    );
    let delivery: Delivery;
    let digest: { recipientDigest: string; ephemeralPubkey?: string };
    stop = false;
    if (!payee.address) {
      delivery = spare?.delivery.kind === "invite"
        ? spare.delivery
        : { kind: "invite", ...(await deps.prepareInvite()) };
      digest = { recipientDigest: (await lib.computeRecipientDigest(delivery.custodyStellarAddress)).toString() };
    } else if (payee.pubKeyHex) {
      delivery = { kind: "inbox", pubKeyHex: payee.pubKeyHex };
      const s = lib.deriveStealthDigest(payee.pubKeyHex);
      digest = { recipientDigest: s.recipientDigest, ephemeralPubkey: s.ephemeralPubHex };
    } else {
      delivery = { kind: "none" };
      digest = { recipientDigest: (await lib.computeRecipientDigest(payee.address)).toString() };
    }
    record = {
      payload: {
        secret: BigInt(lib.randomFieldElement()).toString(16).padStart(64, "0"),
        ...digest,
        amount: Number(payee.stroops),
        tokenId: payee.tokenId,
        contractId: deps.contractId,
        network: "testnet",
        recipientHandle: payee.handle,
      },
      handle: payee.handle,
      address: payee.address,
      line: payee.line,
      delivery,
      status: "sending",
      createdAt: new Date().toISOString(),
      rev: 1,
    };
    stop = true;
    write(address, [
      // This attempt replaces earlier failed ones to the same person.
      ...listRecords(address).map((r) =>
        !r.archived && r.status === "failed" && r.handle === payee.handle ? change(r, { archived: true }) : r
      ),
      record,
    ]);
  } catch (e) {
    return { status: "failed", error: message(e), stop };
  }

  const id = record.payload.secret;
  let blocked = true;
  let signed = false;
  try {
    await deps.store.save(address, listRecords(address));
    blocked = false;
    await deps.deposit(
      commitmentOf(record, computeCommitment),
      payee.stroops,
      async (xdr) => {
        try {
          const out = await deps.signTx(xdr);
          signed = true;
          return out;
        } catch (e) {
          blocked = true;
          throw e;
        }
      },
      payee.tokenId,
      async (tx) => {
        try {
          patchRecord(address, id, { tx });
          await deps.store.save(address, listRecords(address));
        } catch (e) {
          blocked = true;
          throw e;
        }
        record.tx = tx;
      }
    );
  } catch (e) {
    if (e instanceof TxOutcomeUnknown) {
      const error = "The network did not confirm this payment. It may still go through.";
      record = await settle(address, record, { status: "unconfirmed", error }, deps);
      return { status: "unconfirmed", record, error, stop: true };
    }
    const raw = message(e);
    const label = TOKENS.find((t) => t.id === payee.tokenId)?.label;
    let error = humanizeChainError(raw, label, "send");
    // Once signed, a refusal is not proof: a proxy may have resent a deposit
    // that had already landed, and the second copy is what got refused.
    const outcome = signed ? await outcomeOf(record, deps, computeCommitment) : "rejected";
    if (outcome === "landed") {
      record = await deliver(address, await landed(address, record, deps), deps);
      return { status: record.status, record, error: record.error };
    }
    if (outcome !== "rejected" && outcome !== "absent") {
      error = `You signed this payment, but sending it reported an error, so Bullet cannot yet tell whether it was paid. Check it in about two minutes. Reason: ${error}`;
      record = await settle(address, record, { status: "unconfirmed", error }, deps);
      return { status: "unconfirmed", record, error, stop: true };
    }
    record = await settle(address, record, { status: "failed", error }, deps);
    return { status: "failed", record, error, stop: blocked || isInsufficientBalance(raw) };
  }
  record = await deliver(address, await landed(address, record, deps), deps);
  return { status: record.status, record, error: record.error };
}

function commitmentOf({ payload: p }: PaymentRecord, computeCommitment: ComputeCommitment): bigint {
  return BigInt(
    computeCommitment(BigInt("0x" + p.secret).toString(), p.recipientDigest, String(p.amount), String(p.tokenId))
  );
}

/** The deposit is on-chain. From here the record can only be undelivered or sent. */
async function landed(address: string, r: PaymentRecord, deps: DeliverDeps): Promise<PaymentRecord> {
  const next = await settle(address, r, { status: "undelivered", error: "Delivery did not finish." }, deps);
  try {
    deps.onPaid(next);
  } catch {
    // The activity list is a convenience. The payment stands.
  }
  return next;
}

// ---- Delivering ----

async function deliver(address: string, r: PaymentRecord, deps: DeliverDeps): Promise<PaymentRecord> {
  if (r.delivery.kind === "none")
    return settle(address, r, {
      status: "undelivered",
      error: "They have no Bullet inbox. Send them the claim link.",
    }, deps);
  try {
    if (r.delivery.kind === "inbox") await deps.postNote(r.payload, r.delivery.pubKeyHex);
    else await deps.commitInvite(r, r.delivery);
    return settle(address, r, { status: "sent", error: undefined }, deps);
  } catch (e) {
    return settle(address, r, { status: "undelivered", error: `Not delivered. ${message(e)}` }, deps);
  }
}

function find(address: string, id: string): PaymentRecord {
  const r = listRecords(address).find((x) => x.payload.secret === id);
  if (!r) throw new Error("This payment is not saved in this browser.");
  return r;
}

/** Deliver a payment that is already on-chain. Never deposits. */
export async function retryDelivery(address: string, id: string, deps: DeliverDeps): Promise<PaymentRecord> {
  const r = find(address, id);
  return r.status === "undelivered" ? deliver(address, r, deps) : r;
}

// ---- Checking an unknown outcome ----

/** The slice of RPC getTransaction this needs. Close times arrive as strings. */
export interface TxReply {
  status: string;
  latestLedgerCloseTime: number | string;
  oldestLedger: number;
}

/** Slack past the time bound, so the proof does not hinge on the exact ledger
 *  at which the RPC node caught up. */
const EXPIRY_MARGIN_S = 60;

/**
 * What became of a submitted deposit. "absent" is a proof, not a guess: the RPC
 * node says NOT_FOUND while its history covers every ledger that could hold
 * the tx. That is, it starts no later than the first ledger after submission
 * and already contains a ledger closed after the tx's time bound, past which
 * the network rejects it. The node looks the tx up before it reads that range,
 * so one reply could miss a tx ingested in between. The second reply cannot.
 * "undecidable" means the time bound has passed but the node no longer has all
 * of those ledgers, so waiting will not settle it.
 */
export async function depositOutcome(
  tx: SubmittedTx,
  getTx: (hash: string) => Promise<TxReply>
): Promise<"landed" | "rejected" | "absent" | "undecidable" | "unknown"> {
  for (let i = 0; i < 2; i++) {
    let reply: TxReply;
    try {
      reply = await getTx(tx.hash);
    } catch {
      return "unknown";
    }
    if (reply.status === "SUCCESS") return "landed";
    if (reply.status === "FAILED") return "rejected";
    const expired =
      reply.status === "NOT_FOUND" &&
      tx.expiresAt > 0 &&
      Number(reply.latestLedgerCloseTime) > tx.expiresAt + EXPIRY_MARGIN_S;
    if (expired && reply.oldestLedger > tx.afterLedger + 1) return "undecidable";
    if (!expired || !(reply.oldestLedger <= tx.afterLedger + 1)) return "unknown";
  }
  return "absent";
}

export interface CheckDeps extends DeliverDeps {
  getTx: (hash: string) => Promise<TxReply>;
  /** Whether the indexer has the deposit. Only a yes is used: it may lag. */
  isIndexed: (commitment: string) => Promise<boolean>;
}

/** depositOutcome, with the indexer's yes where the RPC node cannot decide. */
async function outcomeOf(r: PaymentRecord, deps: CheckDeps, computeCommitment: ComputeCommitment) {
  // No tx saved means the wallet was never asked to sign.
  const outcome = r.tx ? await depositOutcome(r.tx, deps.getTx) : "absent";
  if (r.tx && (outcome === "landed" || outcome === "rejected" || outcome === "absent")) return outcome;
  return (await deps.isIndexed(commitmentOf(r, computeCommitment).toString()).catch(() => false)) ? "landed" : outcome;
}

/** Settle an unconfirmed payment from the chain. Never deposits. The caller
 *  must hold the round lock, so a "sending" record has no live sender. */
export async function checkPayment(address: string, id: string, deps: CheckDeps): Promise<PaymentRecord> {
  const { computeCommitment } = await import("./commitment");
  const r = find(address, id);
  if (r.status !== "unconfirmed" && r.status !== "sending" && r.status !== "undetermined") return r;
  const outcome = await outcomeOf(r, deps, computeCommitment);
  if (outcome === "landed") return deliver(address, await landed(address, r, deps), deps);
  if (outcome === "undecidable")
    return settle(address, r, {
      status: "undetermined",
      error:
        "The network history no longer covers this payment, so Bullet cannot tell whether it went through. Open the transaction on stellar.expert to look. If it did, send them the claim link.",
    }, deps);
  // An outage now does not bring back the history that is gone.
  if (outcome === "unknown" && r.status === "undetermined") return r;
  if (outcome === "unknown")
    return settle(address, r, {
      status: "unconfirmed",
      error: "Still not decided. It may go through, so do not pay again. Check again in a few minutes.",
    }, deps);
  return settle(address, r, {
    status: "failed",
    error: outcome === "rejected" ? "The network rejected this payment. Nothing was paid." : "This payment expired. Nothing was paid.",
  }, deps);
}

// ---- Locking ----

/**
 * Run `fn` with the round lock. `busy` blocks a second click in this tab
 * synchronously, before any await. The Web Lock blocks other tabs, whichever wallet
 * they use, and is released by the browser if the tab dies. Payments that only
 * the disk still has are put back first: deciding without them could pay twice.
 */
export async function runExclusive(
  busy: { current: boolean },
  locks: Pick<LockManager, "request"> | undefined,
  store: Pick<DurableStore, "load">,
  getAddress: () => Promise<string>,
  fn: (address: string, saved: SavedRecord[]) => Promise<void>
): Promise<void> {
  if (busy.current) return;
  busy.current = true;
  try {
    const address = await getAddress();
    if (!locks) throw new Error("This browser cannot guard against paying twice from two tabs. Use a current browser.");
    await locks.request("bullet.round", { ifAvailable: true }, async (lock) => {
      if (!lock) throw new Error("Payments are being sent from another tab. Wait for it to finish.");
      const saved = await store.load();
      const records = listRecords(address, saved);
      if (JSON.stringify(records) !== JSON.stringify(listRecords(address))) write(address, records);
      await fn(address, saved);
    });
  } finally {
    busy.current = false;
  }
}

/** The rest of a round is paid by the wallet that started it. */
export function requireSender(sender: string | undefined, address: string): void {
  if (sender && sender !== address)
    throw new Error(`This round was started from ${shortAddress(sender)}. Reconnect that wallet to send the rest.`);
}

// ---- Describing ----

export const shortAddress = (a: string) => `${a.slice(0, 4)}...${a.slice(-4)}`;

export function amountParts(r: PaymentRecord): { amount: string; token: string } {
  const token = TOKENS.find((t) => t.id === r.payload.tokenId) ?? TOKENS[0];
  return { amount: formatUnits(BigInt(r.payload.amount), token), token: token.label };
}

export function amountLabel(r: PaymentRecord): string {
  const { amount, token } = amountParts(r);
  return `${amount} ${token}`;
}

/** Whether the sender needs the claim link: nothing else reached the
 *  recipient, or (invites) Bullet may not contact them. */
export const needsLink = (r: PaymentRecord) =>
  r.status === "undelivered" || r.status === "undetermined" || (r.status === "sent" && r.delivery.kind === "invite");
