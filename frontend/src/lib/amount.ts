// Token options and amount parsing, shared by the send form and the payout
// round form.

// Token configuration: id, label, unit presets, decimals (stroops).
export interface TokenConfig {
  id: number;
  label: string;
  prefix: string;  // "$" for USDC, "" for XLM
  presets: readonly number[];
  decimals: bigint;
}
export const TOKENS: TokenConfig[] = [
  { id: 0, label: "USDC", prefix: "$", presets: [1, 10, 50, 100], decimals: 10_000_000n },
  { id: 1, label: "XLM",  prefix: "",  presets: [10, 50, 100, 500], decimals: 10_000_000n },
  { id: 2, label: "USDT", prefix: "$", presets: [1, 10, 50, 100], decimals: 10_000_000n },
];

// Upper bound for a base-unit amount: the contract truncates to u64
// (contracts/zeekpay/src/lib.rs AMOUNT_MAX_EXCLUSIVE = 1 << 64), but
// ClaimPayload.amount (frontend/src/lib/claim_link.ts) carries the amount as
// a JS `number` through JSON, the claim URL, and the notes table. A number
// stops representing every integer exactly above Number.MAX_SAFE_INTEGER, so
// that (much smaller) bound is the one that actually protects against a
// silently rounded amount and is used here.
const MAX_STROOPS = (1n << 64n) - 1n;
const MAX_SAFE_STROOPS = BigInt(Number.MAX_SAFE_INTEGER);
// Smaller of the two bounds; MAX_STROOPS is AMOUNT_MAX_EXCLUSIVE - 1 from contracts/zeekpay/src/lib.rs.
const AMOUNT_UPPER_BOUND = MAX_STROOPS < MAX_SAFE_STROOPS ? MAX_STROOPS : MAX_SAFE_STROOPS;

/** Parse a decimal amount string into base units for `token`, validating
 * sign, decimal precision, and the u64 / safe-integer bound above. */
export function parseAmountInput(
  input: string,
  token: TokenConfig
): { stroops: bigint; error?: undefined } | { stroops?: undefined; error: string } {
  const trimmed = input.trim();
  if (!trimmed) return { error: "Enter an amount." };
  const match = /^(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return { error: "Enter a valid amount." };
  const decimalPlaces = token.decimals.toString().length - 1;
  const [, intPart, fracPart = ""] = match;
  if (fracPart.length > decimalPlaces)
    return { error: `${token.label} supports at most ${decimalPlaces} decimal places.` };
  const stroops = BigInt(intPart) * token.decimals + BigInt(fracPart.padEnd(decimalPlaces, "0") || "0");
  if (stroops <= 0n) return { error: "Amount must be greater than zero." };
  if (stroops > AMOUNT_UPPER_BOUND) return { error: "That amount is too large." };
  return { stroops };
}

/** Base units to a trimmed decimal string, e.g. 25000000n -> "2.5". */
export function formatUnits(v: bigint, token: TokenConfig): string {
  const places = token.decimals.toString().length - 1;
  const frac = (v % token.decimals).toString().padStart(places, "0").replace(/0+$/, "");
  return `${v / token.decimals}${frac ? `.${frac}` : ""}`;
}
