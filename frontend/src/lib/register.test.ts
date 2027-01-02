import assert from "node:assert/strict";
import test from "node:test";
import { offerPasskey } from "./register";

test("passkey buttons wait for an account known to have no wallet", () => {
  assert.equal(offerPasskey(null, false), false);
  assert.equal(offerPasskey({ wallet: { stellar_address: "G" } }, false), false);
  assert.equal(offerPasskey({ wallet: null }, true), false);
  assert.equal(offerPasskey({ wallet: null }, false), true);
});
