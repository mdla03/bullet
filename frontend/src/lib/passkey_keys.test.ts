// Run: node --import tsx/esm --test src/lib/passkey_keys.test.ts
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { derivePasskeySeedHex } from "./passkey_keys";
import { PasskeyError } from "./passkey_wallet";
import { deriveBulletPubKey } from "./register";

before(() => {
  (globalThis as { window?: unknown }).window = { location: { hostname: "localhost" } };
});

/** Software authenticator: PRF is an HMAC of the salt under a per-passkey secret. */
const authenticator = (secret: string) => async (options: CredentialRequestOptions) => {
  const pk = options.publicKey!;
  assert.equal(pk.userVerification, "required");
  assert.equal(pk.rpId, "localhost");
  assert.deepEqual(
    Buffer.from(pk.allowCredentials![0]!.id as Uint8Array).toString(),
    "credential"
  );
  const salt = (pk.extensions as { prf: { eval: { first: Uint8Array } } }).prf.eval.first;
  const first = createHmac("sha256", secret).update(salt).digest();
  return {
    getClientExtensionResults: () => ({
      prf: { results: { first: new Uint8Array(first).buffer } },
    }),
  } as unknown as Credential;
};
const ID = Buffer.from("credential").toString("base64url");
const code = (expected: string) => (err: unknown) =>
  err instanceof PasskeyError && err.code === expected;

describe("derivePasskeySeedHex", () => {
  it("gives the same key each time and another for another passkey", async () => {
    const a = await derivePasskeySeedHex(ID, authenticator("one"));
    const again = await derivePasskeySeedHex(ID, authenticator("one"));
    const other = await derivePasskeySeedHex(ID, authenticator("two"));
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.equal(a, again);
    assert.notEqual(a, other);
    assert.match(deriveBulletPubKey(a), /^[0-9a-f]{64}$/);
  });

  // The salt is permanent: changing it strands every passkey user's notes.
  it("pins the salt", async () => {
    const expected = createHmac("sha256", "one").update("bullet-passkey-key-v1").digest("hex");
    assert.equal(await derivePasskeySeedHex(ID, authenticator("one")), expected);
  });

  it("reports an authenticator without PRF as unsupported", async () => {
    const noPrf = async () =>
      ({ getClientExtensionResults: () => ({}) }) as unknown as Credential;
    await assert.rejects(derivePasskeySeedHex(ID, noPrf), code("unsupported"));
  });

  it("refuses a PRF output that is not 32 bytes", async () => {
    const short = async () =>
      ({
        getClientExtensionResults: () => ({ prf: { results: { first: new ArrayBuffer(16) } } }),
      }) as unknown as Credential;
    await assert.rejects(derivePasskeySeedHex(ID, short), code("unsupported"));
  });

  it("reports a rejected prompt as cancelled", async () => {
    const denied = async () => {
      throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
    };
    await assert.rejects(derivePasskeySeedHex(ID, denied), code("cancelled"));
    await assert.rejects(derivePasskeySeedHex(ID, async () => null), code("cancelled"));
  });
});
