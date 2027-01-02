# Week 3 plan (Sprint 2, days 15 to 21)

Written 2027-01-02 against `master` at `7590b7c`. Scripted testnet runs since then
are listed in `week3-validation.md`. The manual wallet, phone and handle runs are
not done. LOBSTR is off by default (`NEXT_PUBLIC_LOBSTR_ENABLED`) and has only
been simulated. Paths under `frontend/src` unless noted.

## SOW targets for week 3

- D3: Freighter and LOBSTR each complete a testnet deposit and claim through one
  connect screen, with end-to-end tests.
- D4: passkey registration, smart account creation or connection, and signing on
  testnet.
- D1/D2: testnet cycles for GitHub, Discord and Telegram handles, and a payout
  round of at least 10 handles.
- Carried from week 2: a hidden-amount transaction for a GitHub handle, and a
  recorded testnet payout round.

## Status (2027-01-02)

Built: C1 to C4, C9, D3.3, D3.4, D3.6, P1 to P7. Bugs listed under D3 are left
for the fix pass after testing, except where D3.3 and D3.4 needed them (1, 3, 4,
5, 8). Open: C5 to C8, D3.1, D3.2, D3.5, D3.7, D3.8, P8.

P3 has run against the live Channels testnet relayer. A passkey-signed deposit
is on testnet, see `week3-validation.md`. P6 shows on `/register` only, behind
`NEXT_PUBLIC_PASSKEY_ENABLED`.

## Size

Estimate: 76 to 78 h, or 84 to 90 h if LOBSTR needs a signing fallback. The SOW
budgets 54 h for week 3. If time runs short, the order to protect is D1/D2
(closes week 2), then D3, then D4.

| Stream | Estimate | SOW budget | Branch |
|---|---|---|---|
| D1/D2 cycles | 17.5 h (4.5 h by hand) | 18 h | `feat/week3-cycles` |
| D3 LOBSTR | 26 to 28 h (+8 to 12 h fallback) | 14 h | `feat/lobstr-flows` |
| D4 passkey | 32 h | 22 h | `feat/week3-passkey` |

## Order

1. Day one: owner items below, and the LOBSTR phone spike (D3.1). The spike
   decides whether D3 can meet acceptance as written.
2. D1/D2 runs in parallel with everything else. It needs no app code.
3. D3 lands before D4.6. Both change `RegisterFlow`, `ClaimView`, `Inbox` and
   the signer interface.
4. D4.1 to D4.5 can run in parallel with D3.

## Owner items

- [ ] Commit the uncommitted work on `feat/lobstr-flows` (leave the PDFs out).
- [ ] LOBSTR mobile with a funded testnet account.
- [ ] Register Discord and Telegram handles on sendbullet.xyz.
- [ ] Confirm `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` is set in Vercel.
- [ ] Generate an OpenZeppelin Channels testnet API key for the backend.

## D1/D2: testnet cycles

Scripts are under `frontend/`.

- [x] C1. Install, copy `.env.local`, point `NEXT_PUBLIC_RESOLVER_URL` at the
  deployed backend. Verify: tests and typecheck pass. (0.5 h)
- [x] C2. Run `scripts/pool_e2e.mts`. Add an assertion that the in-pool transfer
  has no Horizon effects. Verify: `pool e2e OK`. (2 h)
- [x] C3. New `scripts/round_e2e.mts`: 10 payees through `sendRound`, reject one
  once, retry only that one. Verify: 10 sent, other hashes unchanged. (5 h)
- [x] C4. New `scripts/verify_round_csv.mts`. Verify: every row's hash, sender,
  asset and amount match Horizon. (2 h)
- [ ] C5. Owner: handles resolve to a Bullet key. (1 h)
- [ ] C6. Owner: private send and withdrawal for GitHub, Discord and Telegram,
  recorded. Verify: Stellar Expert shows no effects on the three transfers. (2 h)
- [ ] C7. Owner: round of 10 or more at `/round`, reject one prompt, retry,
  export CSV, record. Verify: C4 passes on the CSV. (1.5 h)
- [ ] C8. Write `d1-d2-validation.md` with hashes, CSV and limits. Redact the
  `claim_link` column, it holds claim secrets. (2 h)
- [x] C9. Add an `e2e` script to `frontend/package.json` and a README line. Keep
  it manual, it depends on the live backend. (1.5 h)

Limits: invites are capped at 5 per 10 minutes. Scripts cannot cover Freighter
prompts, OAuth sign-in or recordings.

## D3: LOBSTR and one connect screen

State of the uncommitted work: connect, transaction signing and message signing
exist in `lib/lobstr.ts` using the Stellar Wallets Kit WalletConnect module, and
the unreachable `ConnectWallet` is removed. Typecheck passed, tests were not run.

Bugs found by reading, not reproduced:

1. Non-`Error` objects display as `[object Object]`.
2. Sign-out never disconnects the session, so a dead session can be reused.
3. Every signing failure, including rejection, reads as "may not support".
4. No network mismatch handling for either wallet.
5. No check that the session granted `stellar_signMessage`.
6. Timeout leaves the QR modal open.
7. Reconnect can switch account silently.
8. Inbox and private balance still say "Freighter" when LOBSTR is connected.

Tasks:

- [ ] D3.1 Phone spike: connect, sign a transaction, sign a message. Record the
  granted methods and a tx hash. (3 h)
- [ ] D3.2 Fix bugs 1, 2, 3, 6, 7. Verify: new cases in `lib/lobstr.test.ts`,
  each watched failing first. (4 h)
- [ ] D3.3 Network, unsupported wallet and cancel states (bugs 4, 5). (4 h)
- [ ] D3.4 One connect screen on send, claim, register, inbox, round and private
  balance (bug 8). (4 to 6 h)
- [ ] D3.5 Only if the spike shows no message signing: a fallback. Needs the
  decision below first. (8 to 12 h)
- [ ] D3.6 `frontend/scripts/wallet_e2e.mts`: deposit and claim per wallet. (6 h)
- [ ] D3.7 Set the WalletConnect project ID, deploy through a PR. (1 h)
- [ ] D3.8 Manual Freighter and LOBSTR runs, hashes and video. (3 h)

## D4: passkey wallet

No contract or circuit change is needed.

- [x] P1. Spike: pin `smart-account-kit@0.10.0` (0.11 needs stellar-sdk 17),
  create a passkey, deploy an account. Verify on-chain the account wasm hash and
  WebAuthn verifier address taken from the kit's docs. (3 h)
- [x] P2. `lib/passkey_wallet.ts`: config, create, connect, errors. Verify: unit
  tests including a rejected prompt. (4 h)
- [x] P3. `backend/src/relay.ts`: server-side proxy to OZ Channels, Bullet calls
  and account deployment only. Verify: a foreign contract call is rejected.
  Week 4 adds quotas and validation here. (3 h)
- [x] P4. `lib/passkey_keys.ts`: derive Bullet keys from the WebAuthn PRF
  extension. Passkey signatures differ each time, so the current method cannot
  be used. Verify: same key after reload. (4 h)
- [x] P5. `backend/src/verify.ts`, `resolver.ts`: link contract (`C...`)
  addresses with a WebAuthn assertion. Verify: wrong key, wrong user and extra
  signer each fail. (6 h)
- [x] P6. Passkey option in `RegisterFlow.tsx` and the connect screen. (5 h)
- [x] P7. `C...` address handling in `lib/recipient.ts`, `lib/trustline.ts`,
  `lib/balance.ts`. (3 h)
- [ ] P8. Testnet run: register, link, sign. Add tests to the list in
  `frontend/package.json`. (4 h)

Week 4: claim and send through the relay.

## Decisions needed

1. LOBSTR without message signing: derive keys from a transaction that can never
   be submitted (the same account then gets a different Bullet key than in
   Freighter, which can strand notes), or limit LOBSTR to send and claim link.
2. Confirm the Chapter Lead accepts a scripted WalletConnect wallet plus a
   recorded phone run as the LOBSTR end-to-end test.
3. Is Freighter outside Stellar Wallets Kit acceptable? The SOW says the screen
   is built on the kit.
4. Passkey keys: PRF only with a clear unsupported message (recommended), or a
   random key with encrypted backup. PRF support varies by device.
5. Passkey `rpId`: `sendbullet.xyz` recommended. Passkeys made on localhost or
   previews will not carry over.

## Security finding: recipient is not bound to the proof

In `contracts/zeekpay/src/lib.rs`, `claim` takes `recipient` without
`require_auth`, and `recipient` is not a public input of the proof.
`transact` does the same on withdrawal. Anyone who holds a valid proof before it
lands, including a relayer, could submit it with their own address. Read from the
code, not exploited.

- The SOW says the relayer cannot move user funds. That does not hold for claims
  and withdrawals. Do not repeat the claim. Tell the Chapter Lead.
- A fix needs a circuit and contract change, which this sprint excludes.
- Older notes (`pipeline/soroban-contract/review.md`) say the recipient is bound.
  They do not match the deployed code.
