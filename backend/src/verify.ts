import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import { Keypair, hash } from "@stellar/stellar-base";
import { ACCOUNT_WASM_HASH, WEBAUTHN_VERIFIER } from "./passkey_config.js";
import type { SmartAccountState } from "./passkey_chain.js";

const sha256 = (data: Buffer): Buffer => createHash("sha256").update(data).digest();

/** SEP-53 domain-separation prefix Freighter prepends before hashing/signing. */
const SEP53_PREFIX = Buffer.from("Stellar Signed Message:\n", "utf8");

/** Challenge signed by the user's Stellar keypair (via Freighter) to prove wallet ownership. */
export function buildLinkWalletChallenge(userId: string): Buffer {
  return Buffer.from(`bullet-link-wallet-v1:${userId}`, "utf8");
}

/**
 * SEP-53 message digest: SHA-256(prefix ‖ message). Freighter's signMessage
 * signs this digest, not the raw challenge bytes, so verification must match.
 */
function sep53Digest(message: Buffer): Buffer {
  const payload = new Uint8Array(SEP53_PREFIX.length + message.length);
  payload.set(SEP53_PREFIX, 0);
  payload.set(message, SEP53_PREFIX.length);
  return hash(Buffer.from(payload));
}

export function verifyLinkWalletSig(
  userId: string,
  stellarAddress: string,
  sigHex: string
): boolean {
  try {
    const kp = Keypair.fromPublicKey(stellarAddress);
    const digest = sep53Digest(buildLinkWalletChallenge(userId));
    const sig = Buffer.from(sigHex, "hex");
    return kp.verify(digest, sig);
  } catch {
    return false;
  }
}

// ── passkey (C address) wallet link ──────────────────────────────────────────

/** Challenge the passkey signs. Binds the user, the account and the Bullet key.
 * Must match frontend/src/lib/passkey_wallet.ts. */
export function buildPasskeyLinkChallenge(
  userId: string,
  contractId: string,
  zeekPayPubKey: string
): Buffer {
  return sha256(
    Buffer.from(`bullet-link-passkey-v1:${userId}:${contractId}:${zeekPayPubKey}`, "utf8")
  );
}

/** All fields base64url, as @simplewebauthn/browser returns them. */
export interface PasskeyAssertion {
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
}

export interface PasskeyLink {
  userId: string;
  contractId: string;
  zeekPayPubKey: string;
  assertion: PasskeyAssertion;
  /** Read from chain, never from the client. */
  account: SmartAccountState;
  allowedOrigins: string[];
  /** Defaults to the hostname of the (allowlisted) origin. */
  rpId?: string;
}

/** Null when the link is proven, otherwise the first check that failed. */
export function passkeyLinkError(link: PasskeyLink): string | null {
  const { account, assertion } = link;
  if (account.wasmHash !== ACCOUNT_WASM_HASH) return "wasm_hash";

  // One Default rule with one signer and nothing else, so no other key or
  // policy can authorize for this account.
  const { rule } = account;
  if (
    account.ruleCount !== 1 ||
    rule.context_type[0] !== "Default" ||
    rule.signers.length !== 1 ||
    rule.policies.length !== 0 ||
    rule.valid_until != null
  )
    return "not_sole_signer";

  const [tag, verifier, keyData] = rule.signers[0]!;
  if (tag !== "External" || verifier !== WEBAUTHN_VERIFIER) return "signer_type";
  const key = Buffer.from(keyData as Uint8Array);
  if (key.length <= 65 || key[0] !== 4) return "signer_type";

  try {
    const clientDataJSON = Buffer.from(assertion.clientDataJSON, "base64url");
    const authData = Buffer.from(assertion.authenticatorData, "base64url");
    const client = JSON.parse(clientDataJSON.toString("utf8")) as {
      type?: string;
      challenge?: string;
      origin?: string;
      crossOrigin?: boolean;
    };
    if (client.type !== "webauthn.get") return "type";
    const challenge = buildPasskeyLinkChallenge(link.userId, link.contractId, link.zeekPayPubKey);
    if (client.challenge !== challenge.toString("base64url")) return "challenge";
    if (!client.origin || !link.allowedOrigins.includes(client.origin)) return "origin";
    if (client.crossOrigin === true) return "origin";

    const rpId = link.rpId || new URL(client.origin).hostname;
    if (authData.length < 37 || !authData.subarray(0, 32).equals(sha256(Buffer.from(rpId))))
      return "rp_id";
    if ((authData[32]! & 0x01) === 0) return "user_presence";

    const publicKey = createPublicKey({
      format: "jwk",
      key: {
        kty: "EC",
        crv: "P-256",
        x: key.subarray(1, 33).toString("base64url"),
        y: key.subarray(33, 65).toString("base64url"),
      },
    });
    const signed = Buffer.concat([authData, sha256(clientDataJSON)]);
    const signature = Buffer.from(assertion.signature, "base64url");
    return verifySignature("sha256", signed, publicKey, signature) ? null : "signature";
  } catch {
    return "malformed";
  }
}
