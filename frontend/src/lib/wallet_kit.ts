// Thin wrapper for multi-wallet connect. Freighter uses its own extension API;
// LOBSTR connects through WalletConnect v2 via the Stellar Wallets Kit
// WalletConnectModule, which opens a Reown AppKit modal for QR scanning.

import {
  freighterRequestAccess,
  freighterSignTransaction,
  freighterSignMessage,
} from "./freighter";

export type SignTx = (xdr: string) => Promise<string>;
export type SignMsg = (msg: string, address: string) => Promise<string | Buffer>;

export interface WalletConnection {
  address: string;
  signTransaction: SignTx;
  signMessage?: SignMsg;
}

const PASSPHRASE =
  process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015";
const FRONTEND_URL =
  process.env.NEXT_PUBLIC_FRONTEND_URL ?? "https://sendbullet.xyz";

async function connectFreighter(): Promise<WalletConnection> {
  const { address } = await freighterRequestAccess();
  return {
    address,
    signTransaction: (xdr) => freighterSignTransaction(xdr, PASSPHRASE),
    signMessage: (msg, addr) => freighterSignMessage(msg, addr),
  };
}

async function connectLobstr(): Promise<WalletConnection> {
  const { StellarWalletsKit, Networks } = await import("@creit.tech/stellar-wallets-kit");
  const { WalletConnectModule, WalletConnectTargetChain } = await import(
    "@creit.tech/stellar-wallets-kit/modules/wallet-connect"
  );

  const projectId = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID;
  if (!projectId) throw new Error("NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID is not set");

  const isTestnet = PASSPHRASE.includes("Test SDF");
  const chain = isTestnet
    ? WalletConnectTargetChain.TESTNET
    : WalletConnectTargetChain.PUBLIC;
  const network = isTestnet ? Networks.TESTNET : Networks.PUBLIC;

  StellarWalletsKit.init({
    network,
    modules: [
      new WalletConnectModule({
        projectId,
        metadata: {
          name: "Bullet",
          description: "Private payments on Stellar",
          url: FRONTEND_URL,
          icons: [`${FRONTEND_URL}/logomark.svg`],
        },
        allowedChains: [chain],
      }),
    ],
  });

  const { address } = await StellarWalletsKit.authModal();

  const signTransaction: SignTx = async (xdr) => {
    const { signedTxXdr } = await StellarWalletsKit.signTransaction(xdr, {
      networkPassphrase: PASSPHRASE,
      address,
    });
    return signedTxXdr;
  };

  return { address, signTransaction };
}

export async function connectWallet(
  walletId: "freighter" | "lobstr"
): Promise<WalletConnection> {
  if (walletId === "freighter") return connectFreighter();
  return connectLobstr();
}
