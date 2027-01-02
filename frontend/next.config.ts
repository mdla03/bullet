import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV !== "production";

// Build connect-src from the runtime endpoints the app actually talks to.
// Values come from NEXT_PUBLIC_* env at build time; we widen host-only so a
// changed path or port still matches, and derive the Supabase realtime (wss)
// origin from its https origin.
function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

// No fallback: the Supabase clients (src/lib/supabase/config.ts) have none
// either, so when NEXT_PUBLIC_SUPABASE_URL is unset there is nothing to allow.
const supabaseOrigin = originOf(process.env.NEXT_PUBLIC_SUPABASE_URL);
const supabaseWs = supabaseOrigin?.replace(/^https:/, "wss:") ?? null;

// Freighter's mobile app can't reach the extension API, so wallet traffic from
// its in-app browser goes over the WalletConnect v2 relay (lib/walletconnect.ts).
// sign-client opens a websocket to the relay and fetches its own config over
// https from the same host.
const walletConnectSrc = [
  "wss://relay.walletconnect.org",
  "https://relay.walletconnect.org",
];

// TelegramLogin.tsx drives the login itself, from our own button: it opens
// oauth.telegram.org in a popup and then reads the result back over XHR. No
// Telegram script runs in our origin and no Telegram frame is embedded, so
// this host is needed in connect-src only. (Their loader needs eval() and
// cannot run under this policy at all; see lib/telegram-widget.ts.)
const telegramConnectSrc = "https://oauth.telegram.org";

// The LOBSTR wallet picker (Reown AppKit) loads its wallet list and logos from
// api.web3modal.org, its font from fonts.reown.com, and runs WalletConnect's
// origin check in a hidden frame. Nothing is added while LOBSTR is off.
// pulse.walletconnect.org stays blocked on purpose: AppKit's events carry the
// page URL, and a claim link's URL holds the claim secret.
const lobstrOn = process.env.NEXT_PUBLIC_LOBSTR_ENABLED === "1";
const verifySrc = lobstrOn ? ["https://verify.walletconnect.org"] : [];

const connectSrc = [
  "'self'",
  originOf(process.env.NEXT_PUBLIC_SOROBAN_RPC_URL),
  originOf(process.env.NEXT_PUBLIC_RESOLVER_URL),
  supabaseOrigin,
  supabaseWs,
  telegramConnectSrc,
  ...walletConnectSrc,
  ...(lobstrOn ? ["https://api.web3modal.org"] : []),
  ...verifySrc,
  // Next.js dev server uses a websocket for HMR / React Fast Refresh.
  isDev ? "ws:" : null,
].filter(Boolean);

// snarkjs + ffjavascript instantiate WebAssembly in the browser, which needs
// 'wasm-unsafe-eval'. Dev additionally needs 'unsafe-eval' for HMR. Next.js
// injects inline bootstrap scripts and inline styles, so without a
// nonce+middleware setup 'unsafe-inline' is required for scripts and styles.
const scriptSrc = [
  "'self'",
  "'unsafe-inline'",
  "'wasm-unsafe-eval'",
  isDev ? "'unsafe-eval'" : null,
].filter(Boolean);

// Provider avatar photos shown on the send screen (RecipientRow, D3 handle
// avatars): github.com is the unregistered-GitHub fallback redirect
// (resolver.ts's githubFallback), which lands on avatars.githubusercontent.com;
// lh3.googleusercontent.com and pbs.twimg.com are where Google and X serve the
// photo a registered user's own identity_data carries (backend/sql/handles_avatar.sql).
const avatarImgSrc = [
  "https://github.com",
  "https://avatars.githubusercontent.com",
  "https://lh3.googleusercontent.com",
  "https://pbs.twimg.com",
];

const csp = [
  `default-src 'self'`,
  `script-src ${scriptSrc.join(" ")}`,
  `style-src 'self' 'unsafe-inline'`,
  `img-src 'self' data: blob: ${avatarImgSrc.join(" ")}`,
  ["font-src 'self' data:", ...(lobstrOn ? ["https://fonts.reown.com"] : [])].join(" "),
  `connect-src ${connectSrc.join(" ")}`,
  ["frame-src 'self'", ...verifySrc].join(" "),
  `worker-src 'self' blob:`,
  `frame-ancestors 'none'`,
  `base-uri 'self'`,
  `form-action 'self'`,
  `object-src 'none'`,
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), payment=()",
  },
];

const nextConfig: NextConfig = {
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  // stellar-sdk uses Node.js APIs; polyfill in browser bundle
  webpack: (config, { isServer }) => {
    if (!isServer) {
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        net: false,
        tls: false,
        crypto: false,
        stream: false,
        http: false,
        https: false,
        zlib: false,
        path: false,
        os: false,
      };
    }
    // @zeekpay/shared is consumed as raw TypeScript (its package.json main is
    // src/index.ts). It re-exports its own "./handles.js" (a .ts file) as a
    // self-reference through its own package name rather than a relative
    // import, so shared/package.json's `exports` map resolves it under both
    // webpack and Turbopack; NodeNext (the backend's resolver) resolves the
    // same self-reference the same way. No webpack-specific config needed
    // here for it.
    // Suppress "Critical dependency" warning from web-worker (snarkjs dep).
    config.module.exprContextCritical = false;
    return config;
  },
};

export default nextConfig;
