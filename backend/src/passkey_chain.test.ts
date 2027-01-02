// readSmartAccount with a fake RPC server.
// Run: node --import tsx/esm --test src/passkey_chain.test.ts
import { describe, it, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { readSmartAccount } from "./passkey_chain.js";
import { ACCOUNT_WASM_HASH } from "./passkey_config.js";

const { StrKey, nativeToScVal, rpc, xdr } = StellarSdk;
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 3));

const wasm = xdr.ContractExecutable.contractExecutableWasm(Buffer.from(ACCOUNT_WASM_HASH, "hex"));
const deployed = {
  entries: [
    { val: { contractData: () => ({ val: () => ({ instance: () => ({ executable: () => wasm }) }) }) } },
  ],
};

let entries: () => unknown;
let simulation: () => unknown;
mock.method(rpc.Server.prototype, "getLedgerEntries", async () => entries());
mock.method(rpc.Server.prototype, "simulateTransaction", async () => simulation());

describe("readSmartAccount", () => {
  beforeEach(() => {
    entries = () => deployed;
    simulation = () => ({ result: { retval: nativeToScVal(1, { type: "u32" }) } });
  });

  it("reads the code hash and rule count", async () => {
    const account = await readSmartAccount(CONTRACT);
    assert.equal(account?.wasmHash, ACCOUNT_WASM_HASH);
    assert.equal(account?.ruleCount, 1);
  });

  it("is null for an absent contract and for one that refuses the calls", async () => {
    entries = () => ({ entries: [] });
    assert.equal(await readSmartAccount(CONTRACT), null);
    entries = () => deployed;
    simulation = () => ({ error: "HostError: Error(WasmVm, MissingValue)" });
    assert.equal(await readSmartAccount(CONTRACT), null);
  });

  it("throws when the RPC or the simulation is down", async () => {
    simulation = () => {
      throw new Error("ECONNRESET");
    };
    await assert.rejects(readSmartAccount(CONTRACT), /ECONNRESET/);
    simulation = () => ({ error: "ledger snapshot unavailable" });
    await assert.rejects(readSmartAccount(CONTRACT), /simulation failed/);
    simulation = () => ({});
    await assert.rejects(readSmartAccount(CONTRACT), /simulation failed/);
    entries = () => {
      throw new Error("ETIMEDOUT");
    };
    await assert.rejects(readSmartAccount(CONTRACT), /ETIMEDOUT/);
  });
});
