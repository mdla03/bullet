// Passkey smart accounts (smart-account-kit). Deployment and fees go through
// the backend relay; the browser holds no relayer key.
import { Address, Contract, StrKey, hash, xdr } from "@stellar/stellar-sdk";
import type { RelayerResponse, SmartAccountKit, SmartAccountConfig } from "smart-account-kit";

// Testnet artifacts of smart-account-kit@0.10.0. The backend pins the same
// values (backend/src/passkey_config.ts); change both together.
export const ACCOUNT_WASM_HASH =
  "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
export const WEBAUTHN_VERIFIER =
  "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F";

export type PasskeyErrorCode = "cancelled" | "unsupported" | "not-found" | "failed" | "unknown";

export class PasskeyError extends Error {
  constructor(
    readonly code: PasskeyErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "PasskeyError";
  }
}

export const PRF_UNSUPPORTED =
  "This passkey cannot create Bullet keys. Your browser or authenticator does not support the WebAuthn PRF extension. Try a different device or browser, or connect a Stellar wallet.";

/** The deployment was sent, but nobody knows yet whether it landed. */
function unknownOutcome(hash?: string, transactionId?: string): PasskeyError {
  const reference = hash
    ? ` Transaction hash: ${hash}`
    : transactionId
      ? ` Relayer transaction id: ${transactionId}`
      : "";
  return new PasskeyError(
    "unknown",
    `The transaction was sent but not confirmed. Your smart account may still have been created, so check before you create another one.${reference}`
  );
}

export function passkeyRpId(): string {
  return process.env.NEXT_PUBLIC_PASSKEY_RP_ID || window.location.hostname;
}

/** Maps a ceremony or kit failure to a message the UI can show as is. */
export function toPasskeyError(err: unknown): PasskeyError {
  for (let e = err; e instanceof Error; e = e.cause) {
    if (e instanceof PasskeyError) return e;
    if (e.name === "NotAllowedError" || e.name === "AbortError") {
      return new PasskeyError("cancelled", "The passkey prompt was closed. Try again.", {
        cause: err,
      });
    }
  }
  const detail = err instanceof Error ? err.message : String(err);
  return new PasskeyError("failed", `Passkey request failed. ${detail}`, { cause: err });
}

export function passkeyConfig(): Omit<SmartAccountConfig, "storage" | "webAuthn"> {
  const resolver = process.env.NEXT_PUBLIC_RESOLVER_URL ?? "http://localhost:3001";
  return {
    rpcUrl: process.env.NEXT_PUBLIC_SOROBAN_RPC_URL ?? "https://soroban-testnet.stellar.org",
    networkPassphrase:
      process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015",
    accountWasmHash: ACCOUNT_WASM_HASH,
    webauthnVerifierAddress: WEBAUTHN_VERIFIER,
    rpId: passkeyRpId(),
    rpName: "Bullet",
    relayerUrl: `${resolver}/relay`,
  };
}

type WebAuthn = NonNullable<SmartAccountConfig["webAuthn"]>;

/** Asks for PRF at registration and stops before deployment if the
 * authenticator cannot provide it. */
export function requirePrf(webAuthn: WebAuthn): WebAuthn {
  return {
    startAuthentication: webAuthn.startAuthentication,
    startRegistration: async ({ optionsJSON, ...rest }) => {
      const response = await webAuthn.startRegistration({
        ...rest,
        optionsJSON: {
          ...optionsJSON,
          extensions: { ...optionsJSON.extensions, prf: {} } as typeof optionsJSON.extensions,
        },
      });
      const results = response.clientExtensionResults as { prf?: { enabled?: boolean } };
      if (!results.prf?.enabled) throw new PasskeyError("unsupported", PRF_UNSUPPORTED);
      return response;
    },
  };
}

type Post = (path: string, init: RequestInit) => Promise<Response>;

/** Replaces the kit's relayer `send`, which has no way to add the session token. */
export function relaySend(post: Post) {
  return async (func: string, auth: string[]): Promise<RelayerResponse> => {
    let res: Response;
    try {
      res = await post("/relay", {
        method: "POST",
        body: JSON.stringify({ func, auth }),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (err) {
      // fetch fails with a TypeError or DOMException, maybe after the relay got
      // the request. Anything else, such as no session, was never sent.
      if (err instanceof TypeError || err instanceof DOMException) throw unknownOutcome();
      throw err;
    }
    const body = (await res.json().catch(() => null)) as {
      success?: boolean;
      outcome?: string;
      error?: string;
      detail?: string;
      data?: { hash?: string; transactionId?: string };
    } | null;
    const { hash, transactionId } = body?.data ?? {};
    const unknown = body ? body.outcome === "unknown" : res.ok || res.status >= 500;
    // With a hash the kit can poll the chain for the real outcome.
    if ((body?.success || unknown) && hash) return { success: true, hash, transactionId };
    if (body?.success || unknown) throw unknownOutcome(hash, transactionId);
    return { success: false, error: body?.detail ?? body?.error ?? `Relay failed (${res.status}).` };
  };
}

let kit: Promise<SmartAccountKit> | null = null;

export function passkeyKit(): Promise<SmartAccountKit> {
  kit ??= (async () => {
    const { SmartAccountKit, IndexedDBStorage } = await import("smart-account-kit");
    const webAuthn = await import("@simplewebauthn/browser");
    const { apiFetch } = await import("./api");
    const made = new SmartAccountKit({
      ...passkeyConfig(),
      storage: new IndexedDBStorage(),
      webAuthn: requirePrf(webAuthn),
    });
    made.relayer!.send = relaySend(apiFetch);
    return made;
  })();
  return kit;
}

export interface PasskeyWallet {
  contractId: string;
  credentialId: string;
}

type CreateKit = Pick<SmartAccountKit, "createWallet">;
type ConnectKit = Pick<
  SmartAccountKit,
  "authenticatePasskey" | "deployerPublicKey" | "networkPassphrase" | "rpc"
>;

export async function createPasskeyWallet(
  userName: string,
  client?: CreateKit
): Promise<PasskeyWallet> {
  try {
    const result = await (client ?? (await passkeyKit())).createWallet("Bullet", userName, {
      autoSubmit: true,
      authenticatorSelection: { residentKey: "required" },
    });
    // The address is only a prediction until the deployment lands.
    const submit = result.submitResult;
    if (!submit?.success) {
      // The kit wraps what relaySend throws.
      if (submit?.error.cause instanceof PasskeyError) throw submit.error.cause;
      const reason = submit?.error.message ?? "";
      // A hash means it was sent. Only an on-chain failure settles it.
      if (submit?.hash && !reason.includes("failed on-chain")) throw unknownOutcome(submit.hash);
      throw new PasskeyError("failed", `The smart account was not deployed. ${reason}`.trim());
    }
    return { contractId: result.contractId, credentialId: result.credentialId };
  } catch (err) {
    throw toPasskeyError(err);
  }
}

/** The address createWallet deploys to. The kit does not export its own version. */
function accountAddress(credentialId: string, deployer: string, passphrase: string): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(passphrase)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: Address.fromString(deployer).toScAddress(),
          // "base64" also reads base64url; the browser Buffer has no "base64url".
          salt: hash(Buffer.from(credentialId, "base64")),
        })
      ),
    })
  );
  return StrKey.encodeContract(hash(preimage.toXDR()));
}

/** Asks which passkey to use, then finds its account on chain.
 *
 * Not the kit's connectWallet: without local records it needs a third-party
 * indexer, and with a stored session it never asks, so another passkey could
 * not be chosen. This does not prove the passkey is the account's signer.
 * POST /wallet/link does, against the signer it reads from chain. */
export async function connectPasskeyWallet(client?: ConnectKit): Promise<PasskeyWallet> {
  try {
    const kit = client ?? (await passkeyKit());
    const { credentialId } = await kit.authenticatePasskey();
    const contractId = accountAddress(credentialId, kit.deployerPublicKey, kit.networkPassphrase);
    // Not getContractData: it reports every RPC failure as a missing contract.
    const { entries } = await kit.rpc
      .getLedgerEntries(new Contract(contractId).getFootprint())
      .catch((cause: unknown) => {
        throw new PasskeyError(
          "failed",
          "Could not reach the Stellar network to look up this passkey's smart account. It may still exist, so do not create another one. Try again.",
          { cause }
        );
      });
    if (!entries.length) {
      throw new PasskeyError(
        "not-found",
        "No Bullet smart account exists for this passkey. If you just created one, wait a minute and try again."
      );
    }
    return { contractId, credentialId };
  } catch (err) {
    throw toPasskeyError(err);
  }
}

/** Challenge for POST /wallet/link. Must match backend/src/verify.ts. */
export async function passkeyLinkChallenge(
  userId: string,
  contractId: string,
  zeekPayPubKey: string
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`bullet-link-passkey-v1:${userId}:${contractId}:${zeekPayPubKey}`)
  );
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** The `assertion` field of POST /wallet/link for a smart account. */
export async function signPasskeyLink(
  userId: string,
  wallet: PasskeyWallet,
  zeekPayPubKey: string,
  webAuthn?: Pick<WebAuthn, "startAuthentication">
): Promise<{ authenticatorData: string; clientDataJSON: string; signature: string }> {
  try {
    const { startAuthentication } = webAuthn ?? (await import("@simplewebauthn/browser"));
    const { response } = await startAuthentication({
      optionsJSON: {
        challenge: await passkeyLinkChallenge(userId, wallet.contractId, zeekPayPubKey),
        rpId: passkeyRpId(),
        userVerification: "required",
        allowCredentials: [{ id: wallet.credentialId, type: "public-key" }],
      },
    });
    const { authenticatorData, clientDataJSON, signature } = response;
    return { authenticatorData, clientDataJSON, signature };
  } catch (err) {
    throw toPasskeyError(err);
  }
}
