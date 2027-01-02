// The fixtures are real { func, auth } payloads produced by
// smart-account-kit@0.10.0 on testnet.
// Run: node --import tsx/esm --experimental-test-module-mocks --test src/relay.test.ts
import { describe, it, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import express from "express";
import * as StellarSdk from "@stellar/stellar-sdk";
import { ACCOUNT_WASM_HASH } from "./passkey_config.js";

const { Address, Asset, Keypair, Networks, StrKey, nativeToScVal, xdr } = StellarSdk;

// chain_config.ts reads this at import time, so set it before relay.js loads.
process.env.ZEEKPAY_CONTRACT_ID = JSON.parse(
  readFileSync(new URL("./fixtures/relay_deposit.json", import.meta.url), "utf8")
).contractId;

let signerWasm: string | null = ACCOUNT_WASM_HASH;
mock.module(new URL("./passkey_chain.js", import.meta.url).href, {
  namedExports: { readWasmHash: async () => signerWasm, readSmartAccount: async () => null },
});

const load = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
const deploy = load("relay_deploy") as { func: string; auth: string[] };
const { contractId, ...deposit } = load("relay_deposit") as {
  func: string;
  auth: string[];
  contractId: string;
};

const config = {
  contractId,
  tokens: { 0: "", 1: Asset.native().contractId(Networks.TESTNET), 2: "" },
};
const OTHER_CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));
const OTHER_ACCOUNT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();

const { checkRelayRequest, relayRouter } = await import("./relay.js");

const func = (b64: string) => xdr.HostFunction.fromXDR(b64, "base64");
const entry = (b64: string) => xdr.SorobanAuthorizationEntry.fromXDR(b64, "base64");
const b64 = (v: { toXDR(format: "base64"): string }) => v.toXDR("base64");
const scAddress = (a: string) => Address.fromString(a).toScAddress();
const addressVal = (a: string) => Address.fromString(a).toScVal();
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });

type Req = { func: string; auth: string[] };

/** Copy of a request with its host function and/or first auth entry edited. */
function edit(
  req: Req,
  change: {
    func?: (f: StellarSdk.xdr.HostFunction) => void;
    entry?: (e: StellarSdk.xdr.SorobanAuthorizationEntry) => void;
  }
): Req {
  const f = func(req.func);
  const e = entry(req.auth[0]!);
  change.func?.(f);
  change.entry?.(e);
  return { func: b64(f), auth: [b64(e)] };
}

/** Same edit applied to the call and to what the signer approved. */
function editCall(change: (call: StellarSdk.xdr.InvokeContractArgs) => void): Req {
  return edit(deposit, {
    func: (f) => change(f.invokeContract()),
    entry: (e) => change(e.rootInvocation().function().contractFn()),
  });
}

const transferSub = (e: StellarSdk.xdr.SorobanAuthorizationEntry) =>
  e.rootInvocation().subInvocations()[0]!;

const rejects = (body: unknown, reason: string) =>
  assert.throws(() => checkRelayRequest(body, config), { message: reason });

const claim = (auth: string[] = []) => ({
  func: b64(
    xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({
        contractAddress: scAddress(config.contractId),
        functionName: "claim",
        args: Array.from({ length: 10 }, () => xdr.ScVal.scvVoid()),
      })
    )
  ),
  auth,
});

describe("relay allowlist", () => {
  it("accepts the kit's deployment payload", () => {
    assert.equal(checkRelayRequest(deploy, config).signer, null);
  });

  it("accepts the kit's signed deposit and names the signer", () => {
    assert.match(checkRelayRequest(deposit, config).signer!, /^C/);
  });

  it("accepts a claim, which needs no auth", () => {
    assert.equal(checkRelayRequest(claim(), config).signer, null);
  });

  it("rejects any extra auth entry", () => {
    rejects(claim(deposit.auth), "auth count");
    rejects({ func: deposit.func, auth: [...deposit.auth, ...deposit.auth] }, "auth count");
    rejects({ func: deploy.func, auth: [...deploy.auth, ...deploy.auth] }, "auth count");
  });

  it("rejects extra fields, such as a signed envelope", () => {
    rejects({ ...claim(), xdr: "AAAA" }, "extra fields");
    rejects({ xdr: "AAAA" }, "extra fields");
  });

  it("rejects trailing bytes after the host function", () => {
    const padded = Buffer.concat([Buffer.from(deposit.func, "base64"), Buffer.alloc(4)]);
    rejects({ func: padded.toString("base64"), auth: deposit.auth }, "bad xdr");
  });

  it("rejects non-canonical base64 and undecoded extra auth", () => {
    rejects({ func: `${deposit.func}\n`, auth: deposit.auth }, "bad xdr");
    rejects({ func: deposit.func, auth: [...deposit.auth, "junk"] }, "auth count");
  });

  it("rejects a deployment with no approval or another approver", () => {
    rejects({ func: deploy.func, auth: [] }, "auth count");
    const req = edit(deploy, {
      entry: (e) => {
        const credentials = e.credentials();
        const inner =
          credentials.switch().name === "sorobanCredentialsAddressV2"
            ? credentials.addressV2()
            : credentials.address();
        inner.address(scAddress(OTHER_ACCOUNT));
      },
    });
    rejects(req, "auth signer");
  });

  it("rejects an extra constructor argument", () => {
    rejects(
      create((c) => {
        c.constructorArgs().push(xdr.ScVal.scvVoid());
      }),
      "constructor args"
    );
  });

  it("rejects a foreign contract", () => {
    rejects(
      editCall((c) => c.contractAddress(scAddress(OTHER_CONTRACT))),
      "contract"
    );
  });

  it("rejects admin functions on the Bullet contract", () => {
    rejects(
      editCall((c) => c.functionName("upgrade")),
      "function"
    );
  });

  it("rejects source-account credentials", () => {
    const req = edit(deposit, {
      entry: (e) => e.credentials(xdr.SorobanCredentials.sorobanCredentialsSourceAccount()),
    });
    rejects(req, "credential type");
  });

  it("rejects approval of a different call", () => {
    const req = edit(deposit, {
      entry: (e) => e.rootInvocation().function().contractFn().functionName("claim"),
    });
    rejects(req, "auth invocation");
  });

  it("rejects a signer other than the payer", () => {
    const req = editCall((c) => (c.args()[0] = addressVal(OTHER_CONTRACT)));
    rejects(req, "auth signer");
  });

  it("rejects a transfer to another recipient, amount, token or function", () => {
    const changes: ((c: StellarSdk.xdr.InvokeContractArgs) => void)[] = [
      (c) => (c.args()[1] = addressVal(OTHER_ACCOUNT)),
      (c) => (c.args()[2] = i128(2_000_000n)),
      (c) => c.contractAddress(scAddress(OTHER_CONTRACT)),
      (c) => c.functionName("approve"),
    ];
    for (const change of changes) {
      const req = edit(deposit, { entry: (e) => change(transferSub(e).function().contractFn()) });
      rejects(req, "sub-invocation");
    }
  });

  it("rejects a second or nested sub-invocation", () => {
    const second = edit(deposit, {
      entry: (e) =>
        e.rootInvocation().subInvocations([transferSub(e), transferSub(e)]),
    });
    rejects(second, "auth sub-invocation");
    const nested = edit(deposit, {
      entry: (e) =>
        transferSub(e).subInvocations([
          new xdr.SorobanAuthorizedInvocation({
            function: transferSub(e).function(),
            subInvocations: [],
          }),
        ]),
    });
    rejects(nested, "sub-invocation");
  });

  it("requires the transact depositor's auth only when funds go in", () => {
    const transact = (publicDeposit: bigint) =>
      b64(
        xdr.HostFunction.hostFunctionTypeInvokeContract(
          new xdr.InvokeContractArgs({
            contractAddress: scAddress(config.contractId),
            functionName: "transact",
            args: [
              ...Array.from({ length: 4 }, () => xdr.ScVal.scvVoid()),
              i128(publicDeposit),
              i128(0n),
              xdr.ScVal.scvU32(1),
              addressVal(OTHER_CONTRACT),
              addressVal(OTHER_ACCOUNT),
            ],
          })
        )
      );
    assert.equal(checkRelayRequest({ func: transact(0n), auth: [] }, config).signer, null);
    rejects({ func: transact(5n), auth: [] }, "auth count");
    rejects({ func: transact(0n), auth: deposit.auth }, "auth count");
  });

  it("rejects other host functions", () => {
    const upload = xdr.HostFunction.hostFunctionTypeUploadContractWasm(Buffer.from("00", "hex"));
    rejects({ func: b64(upload), auth: [] }, "host function");
  });

  const create = (change: (c: StellarSdk.xdr.CreateContractArgsV2) => void): Req =>
    edit(deploy, {
      func: (f) => change(f.createContractV2()),
      entry: (e) => change(e.rootInvocation().function().createContractV2HostFn()),
    });

  it("rejects another wasm, deployer or salt", () => {
    rejects(
      create((c) =>
        c.executable(xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 1)))
      ),
      "wasm hash"
    );
    rejects(
      create((c) => c.contractIdPreimage().fromAddress().address(scAddress(OTHER_ACCOUNT))),
      "deployer"
    );
    rejects(
      create((c) => c.contractIdPreimage().fromAddress().salt(Buffer.alloc(32, 2))),
      "salt"
    );
  });

  it("rejects a second signer, another verifier or a constructor policy", () => {
    rejects(
      create((c) => {
        const signers = c.constructorArgs()[0]!.vec()!;
        signers.push(signers[0]!);
      }),
      "signers"
    );
    rejects(
      create((c) => {
        const signer = c.constructorArgs()[0]!.vec()![0]!.vec()!;
        signer[1] = addressVal(OTHER_CONTRACT);
      }),
      "verifier"
    );
    rejects(
      create((c) => {
        c.constructorArgs()[1]!.map()!.push(
          new xdr.ScMapEntry({ key: addressVal(OTHER_CONTRACT), val: xdr.ScVal.scvVoid() })
        );
      }),
      "policies"
    );
  });

  it("rejects a deployment approval that differs from the deployment", () => {
    const req = edit(deploy, {
      entry: (e) =>
        e.rootInvocation().function().createContractV2HostFn().constructorArgs().pop(),
    });
    rejects(req, "auth invocation");
  });
});

describe("POST /relay", () => {
  const upstreamCalls: { url: string; auth: string; body: unknown }[] = [];
  let upstreamReply = { success: true, data: { hash: "ab".repeat(32) } } as object;
  let upstreamResponse: (() => Response) | null = null;
  let url = "";
  let close = () => {};
  const realFetch = globalThis.fetch;

  before(async () => {
    process.env.OZ_CHANNELS_URL = "https://upstream.invalid/testnet";
    mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
      if (input !== process.env.OZ_CHANNELS_URL) return realFetch(input, init);
      upstreamCalls.push({
        url: input,
        auth: (init.headers as Record<string, string>).Authorization!,
        body: JSON.parse(String(init.body)),
      });
      return upstreamResponse?.() ?? new Response(JSON.stringify(upstreamReply));
    });
    const app = express();
    app.use(express.json());
    app.use(relayRouter(
      (_req, _res, next) => next(),
      (_req, _res, next) => next()
    ));
    const server = app.listen(0);
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/relay`;
    close = () => server.close();
  });
  after(() => close());
  beforeEach(() => {
    upstreamCalls.length = 0;
    signerWasm = ACCOUNT_WASM_HASH;
    upstreamReply = { success: true, data: { hash: "ab".repeat(32) } };
    upstreamResponse = null;
    process.env.OZ_CHANNELS_API_KEY = "test-key";
    process.env.PASSKEY_ENABLED = "1";
  });

  const post = async (body: unknown) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  const payload = { func: deploy.func, auth: deploy.auth };

  it("fails closed without an API key", async () => {
    delete process.env.OZ_CHANNELS_API_KEY;
    const r = await post(payload);
    assert.equal(r.status, 503);
    assert.equal(upstreamCalls.length, 0);
  });

  it("is off unless PASSKEY_ENABLED is exactly 1, even with an API key", async () => {
    for (const value of [undefined, "", "0", "true", " 1"]) {
      if (value === undefined) delete process.env.PASSKEY_ENABLED;
      else process.env.PASSKEY_ENABLED = value;
      const r = await post(payload);
      assert.equal(r.status, 503, `PASSKEY_ENABLED=${value}`);
      assert.equal(r.json.error, "Passkey wallets are not available.");
    }
    assert.equal(upstreamCalls.length, 0);
  });

  it("forwards an allowed request with the key", async () => {
    const r = await post(payload);
    assert.deepEqual(r.json, { success: true, data: { hash: "ab".repeat(32) } });
    assert.deepEqual(upstreamCalls, [
      {
        url: "https://upstream.invalid/testnet",
        auth: "Bearer test-key",
        body: { params: payload },
      },
    ]);
  });

  it("does not forward a rejected request", async () => {
    const r = await post({ ...payload, xdr: "AAAA" });
    assert.equal(r.status, 400);
    assert.equal(upstreamCalls.length, 0);
  });

  it("does not forward for a signer running other code", async () => {
    assert.equal((await post({ func: deposit.func, auth: deposit.auth })).status, 200);
    upstreamCalls.length = 0;
    signerWasm = "00".repeat(32);
    const r = await post({ func: deposit.func, auth: deposit.auth });
    assert.equal(r.status, 400);
    assert.equal(upstreamCalls.length, 0);
  });

  it("reports an unknown outcome when the reply is lost or unreadable", async () => {
    const lost: (() => Response)[] = [
      () => {
        throw new DOMException("timed out", "TimeoutError");
      },
      () => {
        throw new TypeError("fetch failed");
      },
      () => new Response("<html>"),
      () => new Response("<html>", { status: 502 }),
      () => new Response(JSON.stringify({ success: false, error: "x" }), { status: 500 }),
    ];
    for (const [i, reply] of lost.entries()) {
      upstreamCalls.length = 0;
      upstreamResponse = reply;
      const r = await post(payload);
      assert.equal(upstreamCalls.length, 1);
      assert.equal(r.status, 504, `case ${i}`);
      assert.equal(r.json.outcome, "unknown");
    }
  });

  it("keeps the id and hash of a transaction the relayer stopped waiting for", async () => {
    const details = { id: "tx-1", hash: "cd".repeat(32) };
    const reply = { success: false, error: "x", data: { code: "WAIT_TIMEOUT", details } };
    upstreamResponse = () => new Response(JSON.stringify(reply), { status: 504 });
    const r = await post(payload);
    assert.equal(r.json.outcome, "unknown");
    assert.deepEqual(r.json.data, { transactionId: "tx-1", hash: "cd".repeat(32) });
  });

  it("reports a clear refusal as final", async () => {
    const refusals: [number, object][] = [
      [503, { success: false, data: { code: "POOL_CAPACITY" } }],
      [401, { message: "bad key" }],
    ];
    for (const [status, reply] of refusals) {
      upstreamResponse = () => new Response(JSON.stringify(reply), { status });
      const r = await post(payload);
      assert.equal(r.status, 502);
      assert.equal(r.json.outcome, undefined);
    }
  });

  it("does not leak the upstream error", async () => {
    upstreamReply = { success: false, error: "internal detail" };
    const r = await post(payload);
    assert.equal(r.status, 502);
    assert.ok(!JSON.stringify(r.json).includes("internal detail"));
  });
});
