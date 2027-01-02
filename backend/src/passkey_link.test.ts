// Passkey wallet linking, with a software P-256 key as the authenticator.
// Run: node --import tsx/esm --experimental-test-module-mocks --test src/passkey_link.test.ts
import { describe, it, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { AddressInfo } from "node:net";
import { StrKey } from "@stellar/stellar-base";
import { ACCOUNT_WASM_HASH, WEBAUTHN_VERIFIER } from "./passkey_config.js";
import type { SmartAccountState } from "./passkey_chain.js";

process.env.SUPABASE_URL ??= "https://placeholder.supabase.co";
process.env.SUPABASE_ANON_KEY ??= "placeholder_anon_key";
process.env.SUPABASE_SERVICE_ROLE_KEY ??= "placeholder_service_role_key";
delete process.env.PASSKEY_RP_ID;
delete process.env.NEXT_PUBLIC_PASSKEY_RP_ID;

const ORIGIN = "https://sendbullet.xyz";
const USER = "usr_passkey";
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 3));
const PUBKEY = "ab".repeat(32);

const sha256 = (d: Buffer | string) => createHash("sha256").update(d).digest();

function passkey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const point = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x!, "base64url"),
    Buffer.from(jwk.y!, "base64url"),
  ]);
  return { privateKey, keyData: Buffer.concat([point, Buffer.from("credential-id")]) };
}
const owner = passkey();
const stranger = passkey();

function account(): SmartAccountState {
  return {
    wasmHash: ACCOUNT_WASM_HASH,
    ruleCount: 1,
    rule: {
      context_type: ["Default"],
      signers: [["External", WEBAUTHN_VERIFIER, owner.keyData]],
      policies: [],
      valid_until: undefined,
    },
  };
}

const { verifyLinkWalletSig, passkeyLinkError, buildPasskeyLinkChallenge } = await import(
  "./verify.js"
);

function assertion(
  over: {
    key?: ReturnType<typeof passkey>;
    userId?: string;
    pubKey?: string;
    origin?: string;
    type?: string;
    rpId?: string;
    flags?: number;
  } = {}
) {
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: over.type ?? "webauthn.get",
      challenge: buildPasskeyLinkChallenge(
        over.userId ?? USER,
        CONTRACT,
        over.pubKey ?? PUBKEY
      ).toString("base64url"),
      origin: over.origin ?? ORIGIN,
    })
  );
  const authData = Buffer.concat([
    sha256(over.rpId ?? "sendbullet.xyz"),
    Buffer.from([over.flags ?? 0x05]),
    Buffer.alloc(4),
  ]);
  const signature = sign(
    "sha256",
    Buffer.concat([authData, sha256(clientDataJSON)]),
    (over.key ?? owner).privateKey
  );
  return {
    authenticatorData: authData.toString("base64url"),
    clientDataJSON: clientDataJSON.toString("base64url"),
    signature: signature.toString("base64url"),
  };
}

const check = (
  over: Parameters<typeof assertion>[0] = {},
  state: SmartAccountState = account()
) =>
  passkeyLinkError({
    userId: USER,
    contractId: CONTRACT,
    zeekPayPubKey: PUBKEY,
    assertion: assertion(over),
    account: state,
    allowedOrigins: [ORIGIN],
  });

describe("passkeyLinkError", () => {
  it("accepts the sole signer's assertion", () => {
    assert.equal(check(), null);
  });

  it("rejects the wrong key", () => {
    assert.equal(check({ key: stranger }), "signature");
  });

  it("rejects an assertion made for another user or Bullet key", () => {
    assert.equal(check({ userId: "usr_other" }), "challenge");
    assert.equal(check({ pubKey: "cd".repeat(32) }), "challenge");
  });

  it("rejects a foreign origin, rpId, ceremony type or missing user presence", () => {
    assert.equal(check({ origin: "https://evil.example" }), "origin");
    assert.equal(check({ rpId: "evil.example" }), "rp_id");
    assert.equal(check({ type: "webauthn.create" }), "type");
    assert.equal(check({ flags: 0x04 }), "user_presence");
  });

  it("rejects an extra signer, rule or policy", () => {
    const extraSigner = account();
    extraSigner.rule.signers.push(["External", WEBAUTHN_VERIFIER, stranger.keyData]);
    assert.equal(check({}, extraSigner), "not_sole_signer");
    assert.equal(check({}, { ...account(), ruleCount: 2 }), "not_sole_signer");
    const policy = account();
    policy.rule.policies.push("CPOLICY");
    assert.equal(check({}, policy), "not_sole_signer");
  });

  it("rejects other account code or another verifier", () => {
    assert.equal(check({}, { ...account(), wasmHash: "00".repeat(32) }), "wasm_hash");
    const verifier = account();
    verifier.rule.signers[0]![1] = CONTRACT;
    assert.equal(check({}, verifier), "signer_type");
  });

  it("is not satisfied by the Ed25519 check", () => {
    assert.equal(verifyLinkWalletSig(USER, CONTRACT, "00".repeat(64)), false);
  });
});

describe("POST /wallet/link with a smart account", () => {
  let chain: SmartAccountState | null = null;
  const attached: { stellar_address: string; bullet_pubkey: string; signature: string }[] = [];

  mock.module(new URL("./passkey_chain.js", import.meta.url).href, {
    namedExports: { readSmartAccount: async () => chain, readWasmHash: async () => null },
  });
  mock.module(new URL("./supabase.js", import.meta.url).href, {
    namedExports: {
      serviceClient: {},
      verifyJwt: async () => USER,
      requireAuth: (req: { userId?: string }, _res: unknown, next: () => void) => {
        req.userId = USER;
        next();
      },
    },
  });

  let url = "";
  let close = () => {};
  before(async () => {
    const store = await import("./store.js");
    mock.module(new URL("./store.js", import.meta.url).href, {
      namedExports: {
        ...store,
        attachWallet: async (_u: string, wallet: (typeof attached)[number]) => {
          attached.push(wallet);
          return { ok: true, wallet };
        },
      },
    });
    mock.module(new URL("./invite.js", import.meta.url).href, {
      namedExports: { deliverInvitesFor: async () => {} },
    });
    process.env.FRONTEND_URL = ORIGIN;
    const { app } = await import("./resolver.js");
    const server = app.listen(0);
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/wallet/link`;
    close = () => server.close();
  });
  after(() => close());
  beforeEach(() => {
    attached.length = 0;
    chain = account();
  });

  const post = (body: object) =>
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stellarAddress: CONTRACT, zeekPayPubKey: PUBKEY, ...body }),
    });

  it("links the C address", async () => {
    const a = assertion();
    assert.equal((await post({ assertion: a })).status, 200);
    assert.deepEqual(attached, [
      { stellar_address: CONTRACT, bullet_pubkey: PUBKEY, signature: `passkey:${a.signature}` },
    ]);
  });

  it("ignores account state sent by the client", async () => {
    chain = null;
    const res = await post({ assertion: assertion(), account: account() });
    assert.equal(res.status, 400);
    assert.equal(attached.length, 0);
  });

  it("stores nothing for the wrong key", async () => {
    assert.equal((await post({ assertion: assertion({ key: stranger }) })).status, 400);
    assert.equal(attached.length, 0);
  });

  it("does not accept an Ed25519-style signature for a C address", async () => {
    assert.equal((await post({ signature: "00".repeat(64) })).status, 400);
    assert.equal(attached.length, 0);
  });
});
