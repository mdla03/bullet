// POST /relay: server-side proxy to OpenZeppelin Relayer Channels, which pays
// the fees. The API key never reaches the browser.
//
// The body is the kit's { func, auth }. Only two shapes are forwarded:
//   1. deposit / claim / transact on the Bullet contract, authorized by at most
//      one smart account for exactly that call and its token transfer.
//   2. deployment of a smart account with one passkey signer from the kit's
//      default deployer.
// Everything else is rejected. Quotas are week 4 work.
import { Router, type Request, type Response, type RequestHandler } from "express";
import * as StellarSdk from "@stellar/stellar-sdk";
import { CONTRACT_ID } from "./chain_config.js";
import {
  ACCOUNT_WASM_HASH,
  DEPLOYER,
  PASSKEY_DISABLED,
  WEBAUTHN_VERIFIER,
  passkeyEnabled,
} from "./passkey_config.js";
import * as passkeyChain from "./passkey_chain.js";

const { Address, xdr, scValToNative } = StellarSdk;
type Invocation = StellarSdk.xdr.SorobanAuthorizedInvocation;
type AuthEntry = StellarSdk.xdr.SorobanAuthorizationEntry;

const DEFAULT_URL = "https://channels.openzeppelin.com/testnet";
const MAX_XDR_CHARS = 16_384;

export interface RelayConfig {
  contractId: string;
  /** token_id -> SAC contract id. */
  tokens: Record<number, string>;
}

export function relayConfig(): RelayConfig {
  const passphrase = process.env.NETWORK_PASSPHRASE ?? StellarSdk.Networks.TESTNET;
  return {
    contractId: CONTRACT_ID,
    tokens: {
      0: process.env.USDC_SAC_ID ?? "",
      1: StellarSdk.Asset.native().contractId(passphrase),
      2: process.env.USDT_SAC_ID ?? "",
    },
  };
}

export class RelayRejected extends Error {}

function reject(reason: string): never {
  throw new RelayRejected(reason);
}

const same = (a: { toXDR(): Buffer }, b: { toXDR(): Buffer }): boolean =>
  a.toXDR().equals(b.toXDR());

function decode<T extends { toXDR(format: "base64"): string }>(
  type: { fromXDR(data: string, format: "base64"): T },
  value: unknown
): T {
  if (typeof value !== "string" || value.length > MAX_XDR_CHARS) reject("bad xdr");
  let decoded: T;
  try {
    decoded = type.fromXDR(value, "base64");
  } catch {
    reject("bad xdr");
  }
  if (decoded.toXDR("base64") !== value) reject("bad xdr");
  return decoded;
}

function addressCredentials(entry: AuthEntry) {
  const credentials = entry.credentials();
  // Source-account credentials would authorize with the channel account.
  switch (credentials.switch().name) {
    case "sorobanCredentialsAddress":
      return credentials.address();
    case "sorobanCredentialsAddressV2":
      return credentials.addressV2();
    default:
      return reject("credential type");
  }
}

function checkDeploy(func: StellarSdk.xdr.HostFunction, auth: AuthEntry[]): void {
  const create = func.createContractV2();
  const preimage = create.contractIdPreimage();
  if (preimage.switch().name !== "contractIdPreimageFromAddress") reject("deploy preimage");
  const from = preimage.fromAddress();
  if (Address.fromScAddress(from.address()).toString() !== DEPLOYER) reject("deployer");

  const executable = create.executable();
  if (
    executable.switch().name !== "contractExecutableWasm" ||
    executable.wasmHash().toString("hex") !== ACCOUNT_WASM_HASH
  )
    reject("wasm hash");

  const args = create.constructorArgs();
  if (args.length !== 2) reject("constructor args");
  const [signers, policies] = args as [StellarSdk.xdr.ScVal, StellarSdk.xdr.ScVal];
  if (signers.switch().name !== "scvVec" || signers.vec()?.length !== 1) reject("signers");
  if (policies.switch().name !== "scvMap" || policies.map()?.length !== 0) reject("policies");

  const signer = signers.vec()![0]!;
  const parts = signer.switch().name === "scvVec" ? signer.vec() : null;
  if (parts?.length !== 3) reject("signer");
  const [tag, verifier, keyData] = parts as StellarSdk.xdr.ScVal[];
  if (tag!.switch().name !== "scvSymbol" || tag!.sym().toString() !== "External")
    reject("signer");
  if (
    verifier!.switch().name !== "scvAddress" ||
    Address.fromScAddress(verifier!.address()).toString() !== WEBAUTHN_VERIFIER
  )
    reject("verifier");
  if (keyData!.switch().name !== "scvBytes") reject("key data");
  const key = keyData!.bytes();
  if (key.length <= 65 || key.length > 65 + 1023 || key[0] !== 4) reject("key data");
  // The kit salts with sha256(credentialId), the bytes after the public key.
  if (!from.salt().equals(StellarSdk.hash(key.subarray(65)))) reject("salt");

  if (auth.length !== 1) reject("auth count");
  const entry = auth[0]!;
  if (Address.fromScAddress(addressCredentials(entry).address()).toString() !== DEPLOYER)
    reject("auth signer");
  const root = entry.rootInvocation();
  if (
    root.function().switch().name !== "sorobanAuthorizedFunctionTypeCreateContractV2HostFn" ||
    !same(root.function().createContractV2HostFn(), create)
  )
    reject("auth invocation");
  if (root.subInvocations().length !== 0) reject("auth sub-invocation");
}

/** The only sub-invocation allowed: signer pays `amount` into the pool. */
function checkTransfer(
  invocation: Invocation,
  token: string,
  from: string,
  amount: bigint,
  contractId: string
): void {
  const fn = invocation.function();
  if (fn.switch().name !== "sorobanAuthorizedFunctionTypeContractFn") reject("sub-invocation");
  const call = fn.contractFn();
  const args = call.args().map((a) => scValToNative(a));
  if (
    Address.fromScAddress(call.contractAddress()).toString() !== token ||
    call.functionName().toString() !== "transfer" ||
    args.length !== 3 ||
    args[0] !== from ||
    args[1] !== contractId ||
    args[2] !== amount ||
    invocation.subInvocations().length !== 0
  )
    reject("sub-invocation");
}

/** Returns the smart account that signed, or null for calls that need no auth. */
function checkInvoke(
  func: StellarSdk.xdr.HostFunction,
  auth: AuthEntry[],
  config: RelayConfig
): string | null {
  const call = func.invokeContract();
  if (!config.contractId) reject("contract not configured");
  if (Address.fromScAddress(call.contractAddress()).toString() !== config.contractId)
    reject("contract");

  const name = call.functionName().toString();
  const args = call.args();
  // Who must sign, how much they pay in, and in which token.
  let payer: string | null = null;
  let amount = 0n;
  let tokenId = -1;
  try {
    if (name === "deposit" && args.length === 4) {
      payer = String(scValToNative(args[0]!));
      amount = BigInt(scValToNative(args[1]!));
      tokenId = Number(scValToNative(args[3]!));
      if (amount <= 0n) reject("amount");
    } else if (name === "transact" && args.length === 9) {
      amount = BigInt(scValToNative(args[4]!));
      tokenId = Number(scValToNative(args[6]!));
      if (amount > 0n) payer = String(scValToNative(args[7]!));
    } else if (!(name === "claim" && args.length === 10)) {
      reject("function");
    }
  } catch (e) {
    if (e instanceof RelayRejected) throw e;
    reject("arguments");
  }

  if (auth.length !== (payer ? 1 : 0)) reject("auth count");
  if (!payer) return null;

  const entry = auth[0]!;
  const signer = Address.fromScAddress(addressCredentials(entry).address()).toString();
  if (signer !== payer || !StellarSdk.StrKey.isValidContract(signer)) reject("auth signer");

  const root = entry.rootInvocation();
  if (
    root.function().switch().name !== "sorobanAuthorizedFunctionTypeContractFn" ||
    !same(root.function().contractFn(), call)
  )
    reject("auth invocation");

  const token = config.tokens[tokenId];
  const subs = root.subInvocations();
  if (!token || subs.length !== 1) reject("auth sub-invocation");
  checkTransfer(subs[0]!, token, signer, amount, config.contractId);
  return signer;
}

/** Throws RelayRejected unless the body is one of the two allowed shapes. */
export function checkRelayRequest(
  body: unknown,
  config: RelayConfig
): { func: string; auth: string[]; signer: string | null } {
  if (!body || typeof body !== "object") reject("body");
  const { func, auth, ...rest } = body as { func?: unknown; auth?: unknown };
  // `xdr` (a signed envelope) and any other field are not forwarded.
  if (Object.keys(rest).length !== 0) reject("extra fields");
  if (!Array.isArray(auth) || auth.length > 1) reject("auth count");

  const hostFunction = decode(xdr.HostFunction, func);
  const entries = auth.map((a) => decode(xdr.SorobanAuthorizationEntry, a));

  let signer: string | null = null;
  switch (hostFunction.switch().name) {
    case "hostFunctionTypeCreateContractV2":
      checkDeploy(hostFunction, entries);
      break;
    case "hostFunctionTypeInvokeContract":
      signer = checkInvoke(hostFunction, entries, config);
      break;
    default:
      reject("host function");
  }
  return { func: func as string, auth: auth as string[], signer };
}

interface UpstreamReply {
  success?: boolean;
  data?: {
    transactionId?: string;
    hash?: string;
    status?: string;
    code?: string;
    details?: { id?: string; hash?: string };
  };
}

const enabled: RequestHandler = (_req, res, next) => {
  if (passkeyEnabled()) return next();
  res.status(503).json({ success: false, error: PASSKEY_DISABLED });
};

/** `auth` runs before `limit`, so the limit counts per user. */
export function relayRouter(auth: RequestHandler, limit: RequestHandler): Router {
  const router = Router();
  router.post("/relay", enabled, auth, limit, async (req: Request, res: Response) => {
    const fail = (status: number, error: string) =>
      void res.status(status).json({ success: false, error });

    const apiKey = process.env.OZ_CHANNELS_API_KEY;
    if (!apiKey) return fail(503, "Fee sponsoring is not configured");

    try {
      const { func, auth, signer } = checkRelayRequest(req.body, relayConfig());
      // A signing contract runs its own code at our expense, so it must be the
      // account wasm we deploy.
      if (signer && (await passkeyChain.readWasmHash(signer)) !== ACCOUNT_WASM_HASH)
        reject("signer wasm hash");

      let upstream: globalThis.Response | null = null;
      let json: UpstreamReply | null = null;
      try {
        upstream = await fetch(process.env.OZ_CHANNELS_URL || DEFAULT_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ params: { func, auth } }),
          signal: AbortSignal.timeout(60_000),
        });
        json = (await upstream.json()) as UpstreamReply | null;
      } catch (e) {
        console.error("[relay] no readable reply:", e instanceof Error ? e.message : e);
      }

      if (upstream?.ok && json?.success === true) {
        const { transactionId, hash, status } = json.data ?? {};
        return void res.json({ success: true, data: { transactionId, hash, status } });
      }
      console.error("[relay] upstream failed:", upstream?.status, JSON.stringify(json));

      // Only a clear refusal is final. After a timeout, a dropped connection or
      // a server error without a code, the transaction may still land.
      const code = json?.data?.code;
      const refused =
        upstream !== null &&
        json !== null &&
        (code
          ? code !== "WAIT_TIMEOUT"
          : upstream.status < 500 && (json.success === false || !upstream.ok));
      if (refused) return fail(502, "The relayer did not accept the transaction");
      const { transactionId, hash, details } = json?.data ?? {};
      res.status(504).json({
        success: false,
        outcome: "unknown",
        error: "The transaction was submitted but its outcome is unknown",
        data: { transactionId: transactionId ?? details?.id, hash: hash ?? details?.hash },
      });
    } catch (e) {
      if (e instanceof RelayRejected) return fail(400, `Not allowed: ${e.message}`);
      console.error("[relay] failed:", e instanceof Error ? e.message : e);
      fail(502, "Relay failed");
    }
  });
  return router;
}
