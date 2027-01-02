// Bullet keys for passkey accounts. A passkey signature differs every time, so
// the seed comes from the WebAuthn PRF extension: the same passkey and salt
// always give the same 32 bytes. The seed never leaves the browser.
import { PasskeyError, PRF_UNSUPPORTED, passkeyRpId, toPasskeyError } from "./passkey_wallet";

/** Changing this changes every passkey user's Bullet key and strands notes. */
const PRF_SALT = "bullet-passkey-key-v1";

type GetCredential = (options: CredentialRequestOptions) => Promise<Credential | null>;

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const bin = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** 64 hex chars, accepted wherever the wallet signature hex is:
 * deriveBulletPubKey (register.ts) and deriveBulletKeys (notes.ts). */
export async function derivePasskeySeedHex(
  credentialId: string,
  get: GetCredential = (options) => navigator.credentials.get(options)
): Promise<string> {
  let credential: Credential | null;
  try {
    credential = await get({
      publicKey: {
        // Nothing verifies this assertion; only the PRF output is used.
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        rpId: passkeyRpId(),
        allowCredentials: [{ id: fromBase64Url(credentialId), type: "public-key" }],
        // PRF output differs with and without user verification.
        userVerification: "required",
        extensions: {
          prf: { eval: { first: new TextEncoder().encode(PRF_SALT) } },
        } as AuthenticationExtensionsClientInputs,
      },
    });
  } catch (err) {
    throw toPasskeyError(err);
  }
  if (!credential) throw new PasskeyError("cancelled", "The passkey prompt was closed. Try again.");

  const results = (credential as PublicKeyCredential).getClientExtensionResults() as {
    prf?: { results?: { first?: ArrayBuffer } };
  };
  const first = results.prf?.results?.first;
  if (!first || first.byteLength !== 32) throw new PasskeyError("unsupported", PRF_UNSUPPORTED);
  return Array.from(new Uint8Array(first), (b) => b.toString(16).padStart(2, "0")).join("");
}
