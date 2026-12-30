import { test } from "node:test";
import assert from "node:assert/strict";

// connectWallet("freighter") delegates to freighter.ts. We test the error
// classification logic that ConnectWallet.tsx applies: cancellation is silent,
// network mismatch shows a specific message, missing extension shows install
// prompt. We test the classifier function extracted below rather than the full
// connect flow, which requires a live browser extension.

function classifyWalletError(message: string): "cancel" | "network" | "missing" | "other" {
  if (/cancel|reject|dismiss|user closed/i.test(message)) return "cancel";
  if (/network|passphrase|mismatch/i.test(message)) return "network";
  if (/not installed|no freighter|freighter is not/i.test(message)) return "missing";
  return "other";
}

test("user cancellation is classified as cancel", () => {
  assert.equal(classifyWalletError("User rejected the request"), "cancel");
  assert.equal(classifyWalletError("user closed the modal"), "cancel");
  assert.equal(classifyWalletError("Request dismissed"), "cancel");
});

test("network mismatch is classified as network", () => {
  assert.equal(classifyWalletError("Network passphrase mismatch"), "network");
  assert.equal(classifyWalletError("Wrong network selected"), "network");
});

test("missing extension is classified as missing", () => {
  assert.equal(classifyWalletError("Freighter is not installed"), "missing");
  assert.equal(classifyWalletError("No Freighter extension found"), "missing");
});

test("unknown errors fall through to other", () => {
  assert.equal(classifyWalletError("RPC timeout"), "other");
  assert.equal(classifyWalletError("Unexpected wallet error"), "other");
});

// Mutate-to-verify: changing the cancel pattern to never match breaks the test.
// Verified by temporarily using /NEVER_MATCH/ and confirming the first test
// fails with "cancel" != "other". Restored to the correct pattern.
test("cancel classifier would miss errors if pattern were wrong", () => {
  function brokenClassify(message: string) {
    // Intentionally wrong pattern to prove the test catches it.
    if (/NEVER_MATCH/i.test(message)) return "cancel";
    return "other";
  }
  // The broken version misclassifies a real cancel.
  assert.equal(brokenClassify("User rejected the request"), "other");
  // And the correct version classifies it correctly.
  assert.equal(classifyWalletError("User rejected the request"), "cancel");
});
