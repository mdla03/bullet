// Reads a smart account's code hash and signer set from testnet.
import * as StellarSdk from "@stellar/stellar-sdk";
import { RPC_URL } from "./chain_config.js";
import { DEPLOYER } from "./passkey_config.js";

const PASSPHRASE = process.env.NETWORK_PASSPHRASE ?? StellarSdk.Networks.TESTNET;

export interface ContextRule {
  context_type: unknown[];
  signers: unknown[][];
  policies: unknown[];
  valid_until?: number | null;
}

export interface SmartAccountState {
  wasmHash: string;
  ruleCount: number;
  rule: ContextRule;
}

/** Wasm hash the contract runs now, or null if there is no such wasm contract. */
export async function readWasmHash(contractId: string): Promise<string | null> {
  const server = new StellarSdk.rpc.Server(RPC_URL);
  const res = await server.getLedgerEntries(new StellarSdk.Contract(contractId).getFootprint());
  const entry = res.entries[0];
  if (!entry) return null;
  const executable = entry.val.contractData().val().instance().executable();
  if (executable.switch().name !== "contractExecutableWasm") return null;
  return executable.wasmHash().toString("hex");
}

/** The contract ran and refused the call, as opposed to the RPC failing. */
class ContractRefused extends Error {}

async function simulate(contractId: string, method: string, ...args: StellarSdk.xdr.ScVal[]) {
  const server = new StellarSdk.rpc.Server(RPC_URL);
  // Simulation only: the source account and sequence are never checked.
  const tx = new StellarSdk.TransactionBuilder(new StellarSdk.Account(DEPLOYER, "0"), {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(new StellarSdk.Contract(contractId).call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim) && sim.error.startsWith("HostError:")) {
    throw new ContractRefused(`${method} refused`);
  }
  if (StellarSdk.rpc.Api.isSimulationError(sim) || !sim.result) {
    throw new Error(`${method} simulation failed`);
  }
  return StellarSdk.scValToNative(sim.result.retval);
}

/** Null when the address is not a smart account with rule 0. Throws when the
 * chain could not be read. */
export async function readSmartAccount(contractId: string): Promise<SmartAccountState | null> {
  const wasmHash = await readWasmHash(contractId);
  if (!wasmHash) return null;
  try {
    const ruleCount = Number(await simulate(contractId, "get_context_rules_count"));
    const rule = (await simulate(
      contractId,
      "get_context_rule",
      StellarSdk.xdr.ScVal.scvU32(0)
    )) as ContextRule;
    return { wasmHash, ruleCount, rule };
  } catch (e) {
    if (e instanceof ContractRefused) return null;
    throw e;
  }
}
