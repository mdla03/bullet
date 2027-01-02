import assert from "node:assert/strict";
import test from "node:test";
import { deriveBulletPubKey } from "./register";
import { linkPasskeyWallet, type PasskeyLinkDeps } from "./passkey_link";

const SEED = "11".repeat(32);
const assertion = { authenticatorData: "a", clientDataJSON: "c", signature: "s" };

function fakes() {
  const log: unknown[] = [];
  const deps: Omit<PasskeyLinkDeps, "post"> = {
    create: async (name) => (log.push(["create", name]), { contractId: "CNEW", credentialId: "new" }),
    connect: async () => (log.push(["connect"]), { contractId: "COLD", credentialId: "old" }),
    seed: async (id) => (log.push(["seed", id]), SEED),
    sign: async (userId, wallet, key) => (log.push(["sign", userId, wallet.contractId, key]), assertion),
  };
  return { log, deps };
}

test("create links the new account with the key derived from its passkey", async () => {
  const { log, deps } = fakes();
  let sent: unknown;
  await linkPasskeyWallet(
    { mode: "create", userId: "u1", userName: "me" },
    async (path, init) => ((sent = [path, JSON.parse(String(init.body))]), new Response("{}")),
    deps
  );
  const key = deriveBulletPubKey(SEED);
  assert.deepEqual(log, [["create", "me"], ["seed", "new"], ["sign", "u1", "CNEW", key]]);
  assert.deepEqual(sent, ["/wallet/link", { stellarAddress: "CNEW", zeekPayPubKey: key, assertion }]);
});

test("an existing passkey does not deploy a second account", async () => {
  const { log, deps } = fakes();
  await linkPasskeyWallet({ mode: "existing", userId: "u1", userName: "me" }, async () => new Response("{}"), deps);
  assert.deepEqual(log.map((l) => (l as string[])[0]), ["connect", "seed", "sign"]);
});

test("a refused link surfaces the server's reason", async () => {
  const { deps } = fakes();
  await assert.rejects(
    linkPasskeyWallet(
      { mode: "create", userId: "u1", userName: "me" },
      async () => new Response('{"error":"invalid_signature","detail":"wasm_hash"}', { status: 400 }),
      deps
    ),
    /wasm_hash/
  );
});
