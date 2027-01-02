// Passkey smart accounts (smart-account-kit). Deployment and fees go through
// the backend relay; the browser holds no relayer key.
import type { SmartAccountKit, SmartAccountConfig } from "smart-account-kit";

// Testnet artifacts of smart-account-kit@0.10.0. The backend pins the same
// values (backend/src/passkey_config.ts); change both together.
export const ACCOUNT_WASM_HASH =
  "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
export const WEBAUTHN_VERIFIER =
  "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F";

export type PasskeyErrorCode = "cancelled" | "unsupported" | "not-found" | "failed";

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

let kit: Promise<SmartAccountKit> | null = null;

export function passkeyKit(): Promise<SmartAccountKit> {
  kit ??= (async () => {
    const { SmartAccountKit, IndexedDBStorage } = await import("smart-account-kit");
    const webAuthn = await import("@simplewebauthn/browser");
    return new SmartAccountKit({
      ...passkeyConfig(),
      storage: new IndexedDBStorage(),
      webAuthn: requirePrf(webAuthn),
    });
  })();
  return kit;
}

export interface PasskeyWallet {
  contractId: string;
  credentialId: string;
}

type CreateKit = Pick<SmartAccountKit, "createWallet">;
type ConnectKit = Pick<SmartAccountKit, "connectWallet">;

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
    if (!result.submitResult?.success) {
      const reason = result.submitResult?.error.message ?? "";
      throw new PasskeyError("failed", `The smart account was not deployed. ${reason}`.trim());
    }
    return { contractId: result.contractId, credentialId: result.credentialId };
  } catch (err) {
    throw toPasskeyError(err);
  }
}

/** Restores the stored session, or prompts for a passkey when there is none. */
export async function connectPasskeyWallet(client?: ConnectKit): Promise<PasskeyWallet> {
  try {
    const result = await (client ?? (await passkeyKit())).connectWallet({ prompt: true });
    if (!result) throw new PasskeyError("not-found", "No smart account found for this passkey.");
    return { contractId: result.contractId, credentialId: result.credentialId };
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
