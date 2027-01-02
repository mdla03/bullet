// Run: node --import tsx/esm --test src/lib/passkey_wallet.test.ts
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  PasskeyError,
  connectPasskeyWallet,
  createPasskeyWallet,
  passkeyConfig,
  passkeyLinkChallenge,
  requirePrf,
  signPasskeyLink,
} from "./passkey_wallet";

before(() => {
  (globalThis as { window?: unknown }).window = { location: { hostname: "preview.example" } };
});

const code = (expected: string) => (err: unknown) => {
  assert.ok(err instanceof PasskeyError);
  assert.equal(err.code, expected);
  return true;
};
const rejectedPrompt = () => Object.assign(new Error("denied"), { name: "NotAllowedError" });
const wallet = { contractId: "CACCOUNT", credentialId: "cred" };

describe("passkeyConfig", () => {
  it("takes rpId from the env, else the current hostname", () => {
    delete process.env.NEXT_PUBLIC_PASSKEY_RP_ID;
    assert.equal(passkeyConfig().rpId, "preview.example");
    process.env.NEXT_PUBLIC_PASSKEY_RP_ID = "sendbullet.xyz";
    assert.equal(passkeyConfig().rpId, "sendbullet.xyz");
    delete process.env.NEXT_PUBLIC_PASSKEY_RP_ID;
  });

  it("sends through the backend relay and keeps the default deployer", () => {
    const config = passkeyConfig();
    assert.equal(config.relayerUrl, "http://localhost:3001/relay");
    assert.equal(config.deployerSecret, undefined);
  });
});

describe("createPasskeyWallet", () => {
  const client = (result: unknown) => ({ createWallet: async () => result }) as never;

  it("returns the deployed account", async () => {
    const made = await createPasskeyWallet("a", client({ ...wallet, submitResult: { success: true } }));
    assert.deepEqual(made, wallet);
  });

  it("fails when the deployment did not land", async () => {
    const result = { ...wallet, submitResult: { success: false, error: new Error("no") } };
    await assert.rejects(createPasskeyWallet("a", client(result)), code("failed"));
  });

  it("reports a rejected prompt as cancelled, also when wrapped", async () => {
    for (const thrown of [rejectedPrompt(), new Error("wrapped", { cause: rejectedPrompt() })]) {
      const failing = { createWallet: async () => Promise.reject(thrown) } as never;
      await assert.rejects(createPasskeyWallet("a", failing), code("cancelled"));
    }
  });
});

describe("connectPasskeyWallet", () => {
  it("returns the connected account", async () => {
    const kit = { connectWallet: async () => wallet } as never;
    assert.deepEqual(await connectPasskeyWallet(kit), wallet);
  });

  it("reports no account and a rejected prompt", async () => {
    const none = { connectWallet: async () => null } as never;
    await assert.rejects(connectPasskeyWallet(none), code("not-found"));
    const rejected = { connectWallet: async () => Promise.reject(rejectedPrompt()) } as never;
    await assert.rejects(connectPasskeyWallet(rejected), code("cancelled"));
  });
});

describe("requirePrf", () => {
  const registration = (prf: unknown) => {
    const seen: { extensions?: object }[] = [];
    const webAuthn = requirePrf({
      startAuthentication: undefined as never,
      startRegistration: (async (o: { optionsJSON: { extensions?: object } }) => {
        seen.push(o.optionsJSON);
        return { clientExtensionResults: prf ? { prf } : {} };
      }) as never,
    });
    return { seen, run: () => webAuthn.startRegistration({ optionsJSON: {} as never }) };
  };

  it("asks for PRF and passes a capable authenticator", async () => {
    const r = registration({ enabled: true });
    await r.run();
    assert.deepEqual(r.seen[0]!.extensions, { prf: {} });
  });

  it("stops registration when PRF is missing", async () => {
    await assert.rejects(registration(undefined).run(), code("unsupported"));
    await assert.rejects(registration({ enabled: false }).run(), code("unsupported"));
  });
});

describe("wallet link", () => {
  // Same string the backend hashes (backend/src/verify.ts).
  const expected = createHash("sha256")
    .update("bullet-link-passkey-v1:user:CACCOUNT:key")
    .digest("base64url");

  it("matches the backend challenge", async () => {
    assert.equal(await passkeyLinkChallenge("user", "CACCOUNT", "key"), expected);
  });

  it("signs that challenge with this credential and returns the assertion", async () => {
    let options: Record<string, unknown> = {};
    const response = { authenticatorData: "a", clientDataJSON: "c", signature: "s", extra: 1 };
    const out = await signPasskeyLink("user", wallet, "key", {
      startAuthentication: (async (o: { optionsJSON: Record<string, unknown> }) => {
        options = o.optionsJSON;
        return { response };
      }) as never,
    });
    assert.deepEqual(out, { authenticatorData: "a", clientDataJSON: "c", signature: "s" });
    assert.equal(options.challenge, expected);
    assert.equal(options.userVerification, "required");
    assert.deepEqual(options.allowCredentials, [{ id: "cred", type: "public-key" }]);
  });
});
