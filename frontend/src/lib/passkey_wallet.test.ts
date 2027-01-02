// Run: node --import tsx/esm --test src/lib/passkey_wallet.test.ts
import { describe, it, before, mock, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Contract, xdr } from "@stellar/stellar-sdk";
import {
  ACCOUNT_WASM_HASH,
  PasskeyError,
  WEBAUTHN_VERIFIER,
  connectPasskeyWallet,
  createPasskeyWallet,
  passkeyConfig,
  passkeyKit,
  passkeyLinkChallenge,
  relaySend,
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

  it("says the account may exist, with the hash, when it was not confirmed", async () => {
    const hash = "ab".repeat(32);
    const error = new Error("Transaction confirmation timed out");
    const result = { ...wallet, submitResult: { success: false, hash, error } };
    await assert.rejects(createPasskeyWallet("a", client(result)), (err: unknown) => {
      code("unknown")(err);
      assert.match((err as Error).message, /may still have been created/);
      assert.ok((err as Error).message.includes(hash));
      return true;
    });
  });

  it("fails when the deployment failed on-chain", async () => {
    const error = new Error("Transaction failed on-chain");
    const result = { ...wallet, submitResult: { success: false, hash: "ab".repeat(32), error } };
    await assert.rejects(createPasskeyWallet("a", client(result)), code("failed"));
  });

  it("keeps an unknown outcome that the kit wrapped", async () => {
    const cause = new PasskeyError("unknown", "sent");
    const result = { ...wallet, submitResult: { success: false, error: new Error("x", { cause }) } };
    await assert.rejects(createPasskeyWallet("a", client(result)), code("unknown"));
  });

  it("reports a rejected prompt as cancelled, also when wrapped", async () => {
    for (const thrown of [rejectedPrompt(), new Error("wrapped", { cause: rejectedPrompt() })]) {
      const failing = { createWallet: async () => Promise.reject(thrown) } as never;
      await assert.rejects(createPasskeyWallet("a", failing), code("cancelled"));
    }
  });
});

describe("relaySend", () => {
  const hash = "ab".repeat(32);
  const send = (body: unknown, status = 200) =>
    relaySend(async () =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status })
    )("func", ["auth"]);

  it("is what the kit sends with, through apiFetch and its session token", async () => {
    const sent: unknown[] = [];
    mock.module(new URL("./api.ts", import.meta.url).href, {
      namedExports: {
        apiFetch: async (path: string, init: RequestInit) => {
          sent.push([path, JSON.parse(String(init.body))]);
          return new Response(JSON.stringify({ success: true, data: { hash } }));
        },
      },
    });
    const kit = await passkeyKit();
    assert.equal((await kit.relayer!.send("func", ["auth"])).hash, hash);
    assert.deepEqual(sent, [["/relay", { func: "func", auth: ["auth"] }]]);
  });

  it("hands the kit the hash of an unknown outcome, so it checks the chain", async () => {
    const r = await send({ success: false, outcome: "unknown", data: { hash } }, 504);
    assert.equal(r.success, true);
    assert.equal(r.hash, hash);
  });

  it("is unknown without a hash, after a lost reply or an unreadable one", async () => {
    const data = { transactionId: "tx-1" };
    await assert.rejects(send({ success: false, outcome: "unknown", data }, 504), (err: unknown) => {
      code("unknown")(err);
      return (err as Error).message.includes("tx-1");
    });
    await assert.rejects(send({ success: true, data }), code("unknown"));
    await assert.rejects(send("<html>", 502), code("unknown"));
    for (const thrown of [new TypeError("fetch failed"), new DOMException("t", "TimeoutError")]) {
      const lost = relaySend(async () => Promise.reject(thrown));
      await assert.rejects(lost("func", []), code("unknown"));
    }
  });

  it("is final when the backend refused or nothing was sent", async () => {
    assert.deepEqual(await send({ success: false, error: "no" }, 502), { success: false, error: "no" });
    const signedOut = relaySend(async () => Promise.reject(new Error("Not signed in")));
    await assert.rejects(signedOut("func", []), /^Error: Not signed in$/);
  });
});

describe("connectPasskeyWallet", () => {
  // A real testnet account, deployed in d4ad4961a295 (week3-validation.md).
  const deployed = {
    credentialId: "bK8lPQ1Inl19yYQYnzOZP5M17BsdVzrZhjyjEBWhR58",
    contractId: "CBOGHKPFF3LAIUR3TLIOWKGGZNX5TPLORFBLDY5C62MWUJRS2SX3J5DJ",
  };
  const RPC = "https://rpc.example/";

  const instanceKey = (contractId: string) => new Contract(contractId).getFootprint();
  const instanceEntry = (contractId: string) => ({
    key: instanceKey(contractId).toXDR("base64"),
    lastModifiedLedgerSeq: 1,
    xdr: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: new xdr.ExtensionPoint(0),
        contract: new Contract(contractId).address().toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent(),
        val: xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableWasm(
              Buffer.from(ACCOUNT_WASM_HASH, "hex")
            ),
            storage: null,
          })
        ),
      })
    ).toXDR("base64"),
  });

  /** The real kit on a device where `picked` is the passkey the user chooses.
   * Only the RPC host answers; any other request fails, as under our CSP. */
  async function device(t: TestContext, picked: () => Promise<{ id: string }>, rpcDown?: () => Response) {
    const { MemoryStorage, SmartAccountKit } = await import("smart-account-kit");
    const hosts: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      hosts.push(new URL(request.url).host);
      if (!request.url.startsWith(RPC)) throw new TypeError("blocked by CSP");
      if (rpcDown) return rpcDown();
      const { params } = (await request.json()) as { params: { keys: string[] } };
      const found = [instanceEntry(deployed.contractId)].filter((e) => params.keys.includes(e.key));
      return Response.json({ jsonrpc: "2.0", id: 1, result: { entries: found, latestLedger: 9 } });
    });
    const startAuthentication = t.mock.fn(picked);
    const storage = new MemoryStorage();
    const kit = new SmartAccountKit({
      ...passkeyConfig(),
      rpcUrl: RPC,
      storage,
      webAuthn: { startAuthentication, startRegistration: undefined } as never,
    });
    // kit.connectWallet reads this before it asks the indexer.
    t.mock.method(kit.rpc, "getLatestLedger", async () => ({ sequence: 9 }));
    return { kit, storage, hosts, prompts: () => startAuthentication.mock.callCount() };
  }

  it("finds the account on a new device with one prompt and only our RPC", async (t) => {
    const d = await device(t, async () => ({ id: deployed.credentialId }));
    assert.deepEqual(await connectPasskeyWallet(d.kit), deployed);
    assert.equal(d.prompts(), 1);
    assert.deepEqual(d.hosts, ["rpc.example"]);
  });

  it("uses the passkey the user picks, not the stored session", async (t) => {
    const d = await device(t, async () => ({ id: deployed.credentialId }));
    await d.storage.saveSession({
      contractId: WEBAUTHN_VERIFIER,
      credentialId: "b3RoZXI",
      connectedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    assert.deepEqual(await connectPasskeyWallet(d.kit), deployed);
    assert.equal(d.prompts(), 1);
  });

  it("still connects when the stored session is for the same passkey", async (t) => {
    const d = await device(t, async () => ({ id: deployed.credentialId }));
    await d.storage.saveSession({
      ...deployed,
      connectedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    assert.deepEqual(await connectPasskeyWallet(d.kit), deployed);
  });

  it("says no account exists when the chain has none for the passkey", async (t) => {
    const d = await device(t, async () => ({ id: "b3RoZXI" }));
    await assert.rejects(connectPasskeyWallet(d.kit), (err: unknown) => {
      code("not-found")(err);
      return /^No Bullet smart account exists for this passkey\./.test((err as Error).message);
    });
    assert.deepEqual(d.hosts, ["rpc.example"]);
  });

  it("never says not found when the RPC fails", async (t) => {
    const failures = [
      () => { throw new TypeError("Failed to fetch"); },
      () => new Response("down", { status: 503 }),
      () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "internal" } }),
      () => new Response("<html>"),
    ];
    for (const failure of failures) {
      const d = await device(t, async () => ({ id: deployed.credentialId }), failure);
      await assert.rejects(connectPasskeyWallet(d.kit), (err: unknown) => {
        code("failed")(err);
        return /do not create another one/.test((err as Error).message);
      });
      assert.deepEqual(d.hosts, ["rpc.example"]);
      t.mock.restoreAll();
    }
  });

  it("reports a rejected prompt as cancelled, before any request", async (t) => {
    const d = await device(t, async () => Promise.reject(rejectedPrompt()));
    await assert.rejects(connectPasskeyWallet(d.kit), (err: unknown) => {
      code("cancelled")(err);
      return (err as Error).message === "The passkey prompt was closed. Try again.";
    });
    assert.deepEqual(d.hosts, []);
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
