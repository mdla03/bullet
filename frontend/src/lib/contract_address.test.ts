// C (smart account) addresses in recipient, trustline and balance code.
// Run: node --import tsx/esm --test src/lib/contract_address.test.ts
import { describe, it, before, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as StellarSdk from "@stellar/stellar-sdk";

process.env.NEXT_PUBLIC_USDC_SAC_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 5));
// Loaded after the env above: tokens.ts reads it at import time.
let computeRecipientDigest: typeof import("./recipient").computeRecipientDigest;
let ensureTrustline: typeof import("./trustline").ensureTrustline;
let fetchTokenBalance: typeof import("./balance").fetchTokenBalance;
before(async () => {
  ({ computeRecipientDigest } = await import("./recipient"));
  ({ ensureTrustline } = await import("./trustline"));
  ({ fetchTokenBalance } = await import("./balance"));
});

const id = Buffer.alloc(32, 7);
const C = StellarSdk.StrKey.encodeContract(id);
const G = StellarSdk.Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();

/** sha256 of the ScVal::Address XDR with the top byte cleared. */
function digest(scAddressHex: string, key: Buffer): bigint {
  const xdr = Buffer.concat([Buffer.from("00000012" + scAddressHex, "hex"), key]);
  const hash = createHash("sha256").update(xdr).digest();
  hash[0] = 0;
  return BigInt("0x" + hash.toString("hex"));
}

describe("computeRecipientDigest", () => {
  it("encodes a contract address as ScAddress::Contract", async () => {
    assert.equal(await computeRecipientDigest(C), digest("00000001", id));
  });

  it("keeps the account encoding for G addresses", async () => {
    const key = StellarSdk.StrKey.decodeEd25519PublicKey(G);
    assert.equal(await computeRecipientDigest(G), digest("0000000000000000", key));
  });

  it("throws on anything else", async () => {
    await assert.rejects(computeRecipientDigest("MNOTANADDRESS"));
  });
});

describe("ensureTrustline", () => {
  it("does nothing for a smart account: no RPC call, no signature", async () => {
    const rpc = mock.method(StellarSdk.rpc.Server.prototype, "simulateTransaction", async () => {
      throw new Error("must not be called");
    });
    await ensureTrustline(0, C, async () => assert.fail("must not sign"));
    assert.equal(rpc.mock.callCount(), 0);
    rpc.mock.restore();
  });
});

describe("fetchTokenBalance", () => {
  it("reads a smart account's balance from a G source account", async () => {
    let tx: StellarSdk.Transaction | undefined;
    const rpc = mock.method(
      StellarSdk.rpc.Server.prototype,
      "simulateTransaction",
      async (t: StellarSdk.Transaction) => {
        tx = t;
        return {
          result: { retval: StellarSdk.nativeToScVal(42n, { type: "i128" }) },
          transactionData: "x",
        };
      }
    );
    assert.equal(await fetchTokenBalance(0, C), 42n);
    assert.match(tx!.source, /^G/);
    const op = tx!.operations[0] as StellarSdk.Operation.InvokeHostFunction;
    const asked = op.func.invokeContract().args()[0]!;
    assert.equal(StellarSdk.Address.fromScVal(asked).toString(), C);
    rpc.mock.restore();
  });
});
