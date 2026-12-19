import { test } from "node:test";
import { strict as assert } from "node:assert";
import { TxOutcomeUnknown, sendAndConfirm, type SubmitRpc } from "./tx_submit";

function rpc(opts: {
  send?: { status: string; errorResult?: unknown } | Error;
  poll?: { status: string } | Error;
}): SubmitRpc<string> {
  return {
    sendTransaction: async () => {
      if (opts.send instanceof Error) throw opts.send;
      return { hash: "h1", ...(opts.send ?? { status: "PENDING" }) };
    },
    pollTransaction: async () => {
      if (opts.poll instanceof Error) throw opts.poll;
      return opts.poll ?? { status: "SUCCESS" };
    },
  };
}

const definite = (e: unknown) => e instanceof Error && !(e instanceof TxOutcomeUnknown);

test("SUCCESS returns the hash", async () => {
  assert.equal(await sendAndConfirm(rpc({}), "tx", "t"), "h1");
});

test("rejected at submit is a definite failure", async () => {
  await assert.rejects(() => sendAndConfirm(rpc({ send: { status: "ERROR" } }), "tx", "t"), definite);
});

test("FAILED on-chain is a definite failure", async () => {
  await assert.rejects(() => sendAndConfirm(rpc({ poll: { status: "FAILED" } }), "tx", "t"), definite);
});

test("NOT_FOUND after polling is an unknown outcome, with the hash", async () => {
  await assert.rejects(
    () => sendAndConfirm(rpc({ poll: { status: "NOT_FOUND" } }), "tx", "t"),
    (e) => e instanceof TxOutcomeUnknown && e.hash === "h1"
  );
});

test("a network error during submit or poll is an unknown outcome", async () => {
  await assert.rejects(
    () => sendAndConfirm(rpc({ send: new Error("socket hang up") }), "tx", "t"),
    TxOutcomeUnknown
  );
  await assert.rejects(
    () => sendAndConfirm(rpc({ poll: new Error("502") }), "tx", "t"),
    (e) => e instanceof TxOutcomeUnknown && e.hash === "h1"
  );
});
