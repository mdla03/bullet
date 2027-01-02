import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@stellar/stellar-base";

process.env.NEXT_PUBLIC_LOBSTR_ENABLED = "1";

const storage = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  },
});

test("a stored LOBSTR address is used instead of the extension", async () => {
  const freighter = await import("./freighter");
  const { forgetLobstr, lobstrAddress } = await import("./lobstr");
  storage.set("bullet:lobstr-address", "GLOBSTR");
  assert.equal(await freighter.freighterGetAddressIfAllowed(), "GLOBSTR");
  assert.equal(await freighter.freighterAccessState(), "ready");
  forgetLobstr();
  assert.equal(lobstrAddress(), null);
  assert.equal(await freighter.freighterGetAddressIfAllowed(), null);
});

test("only a SEP-53 signature from the connected account is accepted", async () => {
  const { checkSignature } = await import("./lobstr");
  const { sep53Digest } = await import("./walletconnect");
  const [me, other] = [Keypair.random(), Keypair.random()];
  const good = me.sign(sep53Digest("hello")).toString("base64");
  assert.equal(checkSignature("hello", me.publicKey(), good), good);
  const raw = me.sign(Buffer.from("hello")).toString("base64");
  assert.throws(() => checkSignature("hello", me.publicKey(), raw), /SEP-53/);
  assert.throws(() => checkSignature("hello", other.publicKey(), good), /SEP-53/);
});
