// Testnet artifacts of smart-account-kit@0.10.0. The frontend pins the same
// values (frontend/src/lib/passkey_wallet.ts); change both together.
import { Keypair, hash } from "@stellar/stellar-base";

/** Off unless PASSKEY_ENABLED is exactly "1". Covers POST /relay and linking a
 * C address. Keep it off until passkey wallets can open the inbox and claim. */
export const passkeyEnabled = (): boolean => process.env.PASSKEY_ENABLED === "1";
export const PASSKEY_DISABLED = "Passkey wallets are not available.";

/** OpenZeppelin stellar-accounts v0.8.0 account wasm. */
export const ACCOUNT_WASM_HASH =
  "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";

export const WEBAUTHN_VERIFIER =
  "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F";

/** The kit's default deployer. Its seed is public: it only salts addresses. */
export const DEPLOYER = Keypair.fromRawEd25519Seed(
  hash(Buffer.from("openzeppelin-smart-account-kit"))
).publicKey();
