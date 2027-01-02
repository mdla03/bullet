# Week 3 validation

Testnet, run 2027-01-02 on `feat/week3`. Every hash below was checked against
Horizon as successful.

These runs use throwaway accounts, scripted local keys and a virtual passkey
authenticator. They do not drive a real wallet extension, phone, handle sign-in
or authenticator. The manual runs that do are listed at the end and are not done.

Limits: testnet only, amounts are visible on pool deposits and withdrawals,
single-contributor trusted setup, no external audit.

## LOBSTR is off by default

The connect screen offers LOBSTR only when `NEXT_PUBLIC_LOBSTR_ENABLED=1`. It has
never been run with a real LOBSTR wallet, only simulated: unit tests against a
stand-in for Stellar Wallets Kit, and a scripted WalletConnect wallet holding a
local key. With the flag off there is no LOBSTR button, a stored LOBSTR address
is ignored and the Content-Security-Policy gains no hosts. Leave it off until the
phone run below passes.

## Passkey: register, connect, sign (`scripts/passkey_e2e.mts`)

| Step | Transaction |
|---|---|
| Smart account deployment, fee sponsored | [`d4ad4961a295…`](https://stellar.expert/explorer/testnet/tx/d4ad4961a2954b497da31a002a528c99e8e8cf5231a7c997130bbaf3f04e1a38) |
| Fund the account with 1 XLM | [`aa755857e57e…`](https://stellar.expert/explorer/testnet/tx/aa755857e57e852c75bc3c83df49abb99b7f9d766d6ba8cc1343f70373b5f2f5) |
| Deposit authorized by the passkey, fee sponsored | [`67ade44fbb46…`](https://stellar.expert/explorer/testnet/tx/67ade44fbb461062c2855a02464105ce8f50b1c0d09ff78a4070c338470462cf) |

## Hidden amount (`scripts/pool_e2e.mts`)

The in-pool transfer (`send`) has no Horizon effects.

| Step | Transaction |
|---|---|
| fund | [`89bd0b021036…`](https://stellar.expert/explorer/testnet/tx/89bd0b021036773defaf77e6adbde8cf05937eeb286b6d5058b0c47f4b21d171) |
| send | [`a69cfb8c97f8…`](https://stellar.expert/explorer/testnet/tx/a69cfb8c97f8e40f538ca25a35d60003c43f757a1712971ea2fb497a9bb60bc6) |
| withdraw | [`8f5e50587e92…`](https://stellar.expert/explorer/testnet/tx/8f5e50587e92e53b42bb6e27a4375a8adfa960507a62edfff1174c53acb43776) |

## Payout round of 10 (`scripts/round_e2e.mts`)

Line 4 was rejected once and retried alone. The CSV was checked against Horizon.

| Step | Transaction |
|---|---|
| Line 1, 1.01 XLM | [`cbcdb79c859e…`](https://stellar.expert/explorer/testnet/tx/cbcdb79c859e2b9bb961ae2bd6022b543f896de4ba5666097cd181522e0931a0) |
| Line 2, 1.02 XLM | [`5e8e3219d585…`](https://stellar.expert/explorer/testnet/tx/5e8e3219d585b122a57fdc21fb4f39daf6467bfbf98505852ceef5a1eb979f76) |
| Line 3, 1.03 XLM | [`5019ff1a75f4…`](https://stellar.expert/explorer/testnet/tx/5019ff1a75f40f7dc567c51ac18e8ddaf462eee63bb42ca19c9157167f4b1f85) |
| Line 4, 1.04 XLM | [`8c6c19c30458…`](https://stellar.expert/explorer/testnet/tx/8c6c19c304587bc4eeeaca1190782f15a1b60b1e40460703d0e20433ab20fdb1) |
| Line 5, 1.05 XLM | [`46c0d714515c…`](https://stellar.expert/explorer/testnet/tx/46c0d714515cb69fe09baa4ea98c7443ac5ef40dd1cf74199710761f616e0590) |
| Line 6, 1.06 XLM | [`e947ee36a07d…`](https://stellar.expert/explorer/testnet/tx/e947ee36a07d301bf6d12804246b5a17c2b7df2321fbbaab4785481d2f198965) |
| Line 7, 1.07 XLM | [`5bdc0d2cb412…`](https://stellar.expert/explorer/testnet/tx/5bdc0d2cb412dd0ad11206dbb072157cd0de288df7a3b3a2675f2f96d330478a) |
| Line 8, 1.08 XLM | [`a088686b6a78…`](https://stellar.expert/explorer/testnet/tx/a088686b6a78cea00a185998088076cd71d301792bf3260c9ba774f878068683) |
| Line 9, 1.09 XLM | [`85ecbdd0bf21…`](https://stellar.expert/explorer/testnet/tx/85ecbdd0bf21664966b9a871726acd25cdab532c6d5ffa7f303623a177b0755b) |
| Line 10, 1.1 XLM | [`286036936a28…`](https://stellar.expert/explorer/testnet/tx/286036936a28517aa045e7670ed43c057304c47665b38ae6e427d2d05fe22ff2) |

## Deposit and claim per wallet path (`scripts/wallet_e2e.mts`)

| Step | Transaction |
|---|---|
| freighter: deposit | [`df8c2642e9f2…`](https://stellar.expert/explorer/testnet/tx/df8c2642e9f245793ec8c7dbf926478cde52591d0b0f6a877a23c49cf33beef6) |
| freighter: claim | [`87d618caafb1…`](https://stellar.expert/explorer/testnet/tx/87d618caafb15d30ca7df21b17f68e75a11acf589b33bef12efe27ba86bcd20f) |
| lobstr (simulated): deposit | [`5f32784950a1…`](https://stellar.expert/explorer/testnet/tx/5f32784950a16c562e7cdfac87231f12e81a86d566b9e25a1ca24f15f582bb5b) |
| lobstr (simulated): claim | [`19dde004a7ff…`](https://stellar.expert/explorer/testnet/tx/19dde004a7ff12831df14b326c60da18c571866a95284f46605793748e75e0f6) |

## Manual runs still required

Record the screen and add each hash here.

- [ ] Freighter extension: connect on the new screen, one send, one claim.
- [ ] LOBSTR phone, with `NEXT_PUBLIC_LOBSTR_ENABLED=1` and a real WalletConnect
  project ID: connect, one deposit, one claim. Note whether it signs messages.
- [ ] Private send and withdrawal to a GitHub handle.
- [ ] The same for a Discord handle.
- [ ] The same for a Telegram handle.
- [ ] `/round` with 10 or more handles, one prompt rejected and retried. Export
  the CSV, check it with `scripts/verify_round_csv.mts`, remove the
  `claim_link` column before committing it.
- [ ] Passkey on a real device at `/register` (needs
  `NEXT_PUBLIC_PASSKEY_ENABLED=1`).
