import { mock, test } from "node:test";
import assert from "node:assert/strict";

process.env.SENDGRID_API_KEY = "test";
process.env.FRONTEND_URL = "https://bullet.test";
const mails: { subject: string; text: string; html: string }[] = [];
mock.module("@sendgrid/mail", {
  defaultExport: {
    setApiKey: () => {},
    send: async (m: (typeof mails)[number]) => void mails.push(m),
  },
});
const { buildClaimLink, formatAmount, sendClaimEmail } = await import("./email.js");

const base = { secret: "ab", recipientDigest: "12", amount: 105_000_001 };
const decode = (link: string) =>
  JSON.parse(Buffer.from(new URL(link).searchParams.get("p")!, "base64url").toString());

test("the claim link carries the token for XLM and USDT", () => {
  assert.deepEqual(decode(buildClaimLink({ ...base, tokenId: 1 })), { ...base, tokenId: 1 });
  assert.deepEqual(decode(buildClaimLink({ ...base, tokenId: 2 })), { ...base, tokenId: 2 });
});

test("a payload without a token, or with USDC, keeps the old link", () => {
  assert.deepEqual(decode(buildClaimLink(base)), base);
  assert.equal(buildClaimLink({ ...base, tokenId: 0 }), buildClaimLink(base));
});

test("amounts are exact and name their token", () => {
  assert.equal(formatAmount(105_000_001, 1), "10.5000001 XLM");
  assert.equal(formatAmount(4_000_000, 2), "0.4 USDT");
  assert.equal(formatAmount(250_000_000), "25 USDC");
  assert.equal(formatAmount(Number.MAX_SAFE_INTEGER, 0), "900719925.4740991 USDC");
  // tokenId is sender-supplied and lands in the email's HTML.
  assert.equal(formatAmount(10_000_000, "<b>" as unknown as number), "1 tokens");
});

test("the email states the given amount everywhere, and nothing about USDC", async () => {
  await sendClaimEmail("a@b.co", "https://bullet.test/c?p=x", formatAmount(5_000_000, 1), 30);
  const [m] = mails;
  for (const part of [m.subject, m.text, m.html]) {
    assert.match(part, /0\.5 XLM/);
    assert.doesNotMatch(part, /USDC|\$/);
  }
});
