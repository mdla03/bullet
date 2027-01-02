import assert from "node:assert/strict";
import test from "node:test";
import { humanizeChainError } from "./chain_errors";

test("wallet messages are shown as they are", () => {
  for (const raw of [
    "You cancelled the request in LOBSTR.",
    "Freighter is on another network. Switch it to Testnet and try again.",
    "LOBSTR returned no signed transaction.",
  ]) {
    assert.equal(humanizeChainError(raw, "XLM"), raw);
    assert.equal(humanizeChainError(raw, "XLM", "send"), raw);
  }
  assert.equal(humanizeChainError("HostError", "XLM"), "Claim failed. The network rejected the transaction.");
});
