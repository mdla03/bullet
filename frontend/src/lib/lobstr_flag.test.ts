// The LOBSTR flag, and the screens and headers that depend on it.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const KEY = "bullet:lobstr-address";
const storage = new Map<string, string>();
let reloads = 0;
Object.assign(globalThis, {
  React, // tsx compiles the components' JSX to React.createElement
  localStorage: {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  },
  window: { location: { reload: () => void reloads++ } },
});

function setFlag(value?: string) {
  if (value === undefined) delete process.env.NEXT_PUBLIC_LOBSTR_ENABLED;
  else process.env.NEXT_PUBLIC_LOBSTR_ENABLED = value;
}

test("unless the flag is exactly 1, a stored LOBSTR address is ignored", async () => {
  const { lobstrAddress } = await import("./lobstr");
  const { freighterGetAddressIfAllowed } = await import("./freighter");
  storage.set(KEY, "GLOBSTR");
  for (const off of [undefined, "", "0", "true"]) {
    setFlag(off);
    assert.equal(lobstrAddress(), null, `flag ${off}`);
  }
  assert.equal(await freighterGetAddressIfAllowed(), null);
  setFlag("1");
  assert.equal(lobstrAddress(), "GLOBSTR");
});

test("the connect screen offers LOBSTR only with the flag", async () => {
  const { ConnectWallet } = await import("../components/ConnectWallet");
  const html = () =>
    renderToStaticMarkup(React.createElement(ConnectWallet, { state: "ready", verb: "Open" }));
  storage.set(KEY, "GLOBSTR");
  setFlag();
  assert.doesNotMatch(html(), /LOBSTR/);
  assert.match(html(), /Open with Freighter/);
  setFlag("1");
  assert.match(html(), /Open with LOBSTR/);
});

test("disconnect shows only while LOBSTR is connected, and forgets it", async () => {
  const { LobstrDisconnect } = await import("../components/ConnectWallet");
  let button: ReturnType<typeof LobstrDisconnect> = null;
  const render = () => {
    renderToStaticMarkup(React.createElement(() => (button = LobstrDisconnect())));
    return button;
  };
  setFlag("1");
  storage.clear();
  assert.equal(render(), null);
  storage.set(KEY, "GLOBSTR");
  setFlag();
  assert.equal(render(), null);
  setFlag("1");
  const click = render()!.props.onClick();
  assert.equal(storage.get(KEY), undefined);
  // The disconnect request goes out first.
  assert.equal(reloads, 0);
  await click;
  assert.equal(reloads, 1);
});

function csp(flag?: string): Promise<Map<string, string>> {
  setFlag(flag);
  const path = require.resolve("../../next.config");
  delete require.cache[path];
  const config = require(path).default;
  return config.headers().then((rules: { headers: { key: string; value: string }[] }[]) => {
    const value = rules[0].headers.find((h) => h.key === "Content-Security-Policy")!.value;
    return new Map(value.split("; ").map((d) => [d.split(" ")[0], d]));
  });
}

test("the CSP allows the wallet picker's hosts only with the flag", async () => {
  const [off, on] = [await csp(), await csp("1")];
  assert.equal(off.get("font-src"), "font-src 'self' data:");
  assert.equal(off.get("frame-src"), "frame-src 'self'");
  assert.doesNotMatch([...off.values()].join("; "), /web3modal|reown|verify\.walletconnect/);

  assert.equal(on.get("font-src"), "font-src 'self' data: https://fonts.reown.com");
  assert.equal(on.get("frame-src"), "frame-src 'self' https://verify.walletconnect.org");
  assert.match(on.get("connect-src")!, / https:\/\/api\.web3modal\.org https:\/\/verify\.walletconnect\.org/);
  // Its events carry page URLs, and a claim link's URL holds the claim secret.
  assert.doesNotMatch([...on.values()].join("; "), /pulse|\*/);
  for (const directive of ["default-src", "script-src", "style-src", "img-src"])
    assert.equal(on.get(directive), off.get(directive));
});
