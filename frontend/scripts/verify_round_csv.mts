// Check an exported payout round CSV against Horizon: every paid row's hash,
// sender, asset and amount. Read only.
//
// Run:  npx tsx --env-file=.env.local scripts/verify_round_csv.mts payout-round.csv <sender G...>

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as StellarSdk from "@stellar/stellar-sdk";

const { HORIZON_URL, NETWORK_PASSPHRASE, CONTRACT_ID, horizonRecords, retry } = await import("./_e2e_lib.mjs");
const { TOKENS, parseAmountInput } = await import("../src/lib/amount");
const { TOKEN_SAC } = await import("../src/lib/tokens");

/** roundCsv quotes every cell, and a quoted cell may hold commas or newlines. */
function parseCsv(text: string): Record<string, string>[] {
  const lines: string[][] = [[]];
  let end = 0;
  for (const m of text.trim().matchAll(/"((?:[^"]|"")*)"(,|\r?\n|$)/gy)) {
    lines.at(-1)!.push(m[1].replace(/""/g, '"'));
    end = m.index + m[0].length;
    if (m[2] && m[2] !== ",") lines.push([]);
  }
  assert.equal(end, text.trim().length, "CSV is not in the exported format (re-saved by a spreadsheet?)");
  const [header, ...rows] = lines;
  return rows.map((cells) => {
    assert.equal(cells.length, header.length, "CSV row has the wrong number of cells");
    return Object.fromEntries(header.map((h, i) => [h, cells[i]]));
  });
}

/** Returns the number of rows verified. Throws on the first mismatch. */
export async function verifyRoundCsv(csv: string, sender: string): Promise<number> {
  const seen = new Set<string>();
  for (const row of parseCsv(csv)) {
    const at = `line ${row.line}`;
    // Rows that were never paid have nothing to check.
    if (["failed", "blocked", "left out", "pending"].includes(row.status)) {
      console.log(`  ${at} skipped (${row.status})`);
      continue;
    }
    assert.ok(["sent", "undelivered"].includes(row.status), `${at}: payment is ${row.status}`);
    const hash = row.tx_hash;
    assert.match(hash, /^[0-9a-f]{64}$/, `${at}: no tx hash`);
    assert.ok(!seen.has(hash), `${at}: hash repeats another row`);
    seen.add(hash);

    const tx = await retry("horizon tx", async () => {
      const res = await fetch(`${HORIZON_URL}/transactions/${hash}`);
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${hash}`);
      return (await res.json()) as { successful: boolean; source_account: string };
    });
    assert.equal(tx.successful, true, `${at}: transaction failed`);
    assert.equal(tx.source_account, sender, `${at}: sender`);

    const changes = (await horizonRecords(hash, "operations")).flatMap((o) => o.asset_balance_changes ?? []);
    assert.equal(changes.length, 1, `${at}: expected one transfer`);
    const [c] = changes;
    assert.equal(c.from, sender, `${at}: paid from`);
    assert.equal(c.to, CONTRACT_ID, `${at}: not paid into the Bullet contract`);
    const token = TOKENS.find((t) => t.label === row.token);
    assert.ok(token, `${at}: unknown token ${row.token}`);
    const asset = c.asset_type === "native" ? StellarSdk.Asset.native() : new StellarSdk.Asset(c.asset_code, c.asset_issuer);
    assert.equal(asset.contractId(NETWORK_PASSPHRASE), TOKEN_SAC[token.id], `${at}: asset`);
    assert.equal(parseAmountInput(c.amount, token).stroops, parseAmountInput(row.amount, token).stroops, `${at}: amount`);
    console.log(`  ${at} ok ${row.amount} ${row.token} ${hash}`);
  }
  assert.ok(seen.size > 0, "no paid rows in the CSV");
  return seen.size;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [file, sender] = process.argv.slice(2);
  if (!file || !sender) throw new Error("usage: verify_round_csv.mts <file.csv> <sender address>");
  console.log(`round csv OK, ${await verifyRoundCsv(readFileSync(file, "utf8"), sender)} rows verified`);
}
