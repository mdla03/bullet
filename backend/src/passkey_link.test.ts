// Passkey wallet linking, with a software P-256 key as the authenticator.
// Run: node --import tsx/esm --experimental-test-module-mocks --test src/passkey_link.test.ts
import { describe, it, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Keypair, StrKey, hash } from "@stellar/stellar-base";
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

const {
  verifyLinkWalletSig,
  passkeyLinkError,
  buildPasskeyLinkChallenge,
  buildLinkWalletChallenge,
} = await import("./verify.js");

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

describe("POST /wallet/link", () => {
  let chain: SmartAccountState | null = null;
  let chainDown = false;
  let chainReads = 0;
  let user = USER;
  const attached: { stellar_address: string; bullet_pubkey: string; signature: string }[] = [];

  mock.module(new URL("./passkey_chain.js", import.meta.url).href, {
    namedExports: {
      readSmartAccount: async () => {
        chainReads++;
        if (chainDown) throw new Error("rpc down");
        return chain;
      },
      readWasmHash: async () => null,
    },
  });
  mock.module(new URL("./supabase.js", import.meta.url).href, {
    namedExports: {
      serviceClient: {},
      verifyJwt: async () => USER,
      requireAuth: (req: { userId?: string }, _res: unknown, next: () => void) => {
        req.userId = user;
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
    chainDown = false;
    chainReads = 0;
    user = USER;
    process.env.PASSKEY_ENABLED = "1";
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

  it("refuses a C address before reading the chain when the switch is off", async () => {
    for (const value of ["", "0", "true"]) {
      process.env.PASSKEY_ENABLED = value;
      const res = await post({ assertion: assertion() });
      assert.equal(res.status, 503);
      assert.equal(((await res.json()) as { error: string }).error, "passkey_disabled");
    }
    assert.equal(chainReads, 0);
    assert.equal(attached.length, 0);
  });

  it("answers 503 when the chain cannot be read", async () => {
    chainDown = true;
    const res = await post({ assertion: assertion() });
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { error: string }).error, "unavailable");
  });

  it("falls back to the frontend rpId when PASSKEY_RP_ID is empty", async () => {
    process.env.PASSKEY_RP_ID = "";
    process.env.NEXT_PUBLIC_PASSKEY_RP_ID = "rp.example";
    try {
      assert.equal((await post({ assertion: assertion({ rpId: "rp.example" }) })).status, 200);
    } finally {
      delete process.env.PASSKEY_RP_ID;
      delete process.env.NEXT_PUBLIC_PASSKEY_RP_ID;
    }
  });

  const freighter = Keypair.random();
  /** SEP-53 signature over the link challenge, as Freighter makes it. */
  const freighterLink = (signer = freighter, userId = user) => {
    const message = Buffer.concat([
      Buffer.from("Stellar Signed Message:\n"),
      buildLinkWalletChallenge(userId),
    ]);
    return {
      stellarAddress: freighter.publicKey(),
      signature: signer.sign(hash(message)).toString("hex"),
    };
  };

  it("links a Freighter wallet with the switch off", async () => {
    delete process.env.PASSKEY_ENABLED;
    const link = freighterLink();
    assert.equal((await post(link)).status, 200);
    assert.deepEqual(attached, [
      { stellar_address: link.stellarAddress, bullet_pubkey: PUBKEY, signature: link.signature },
    ]);
  });

  it("rejects a Freighter signature by another key or for another user", async () => {
    for (const bad of [freighterLink(Keypair.random()), freighterLink(freighter, "usr_other")]) {
      const res = await post(bad);
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error: "invalid_signature" });
    }
    assert.equal(attached.length, 0);
  });

  it("rate limits C addresses per user, and never Freighter", async () => {
    user = "usr_limited";
    chain = null;
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) codes.push((await post({ assertion: assertion() })).status);
    assert.deepEqual(codes, [...Array(10).fill(400), 429]);
    assert.equal(chainReads, 10);
    for (let i = 0; i < 12; i++) assert.equal((await post(freighterLink())).status, 200);
    user = "usr_unlimited";
    assert.equal((await post({ assertion: assertion() })).status, 400);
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
