// A failed query must never read as "nobody owns this handle": /resolve's 404
// is what lets a sender pay an invite. Runs the real store.ts and resolver.ts
// over a fake Supabase client whose queries can be made to fail one at a time.
// Run: node --import tsx/esm --experimental-test-module-mocks --test src/resolve_db_errors.test.ts
import { describe, it, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response, NextFunction } from "express";

type Query = "lookup" | "profile" | "handles" | "wallet" | "create profile";
const SECRET = "relation public.secret_table does not exist";
let failing: Query | null;
let rows: Record<Query, unknown>;

beforeEach(() => {
  failing = null;
  rows = {
    lookup: [{ handle_normalized: "github:dev", user_id: "u1", avatar_url: null }],
    profile: { id: "u1", created_at: "2026-01-01" },
    handles: [],
    wallet: { user_id: "u1", stellar_address: "GDEV", bullet_pubkey: "aa", previous: [] },
    "create profile": { id: "u1", created_at: "2026-01-01" },
  };
});

function from(table: string) {
  let query: Query | null =
    table === "handles" ? "handles" : table === "profiles" ? "profile" : table === "wallets" ? "wallet" : null;
  const run = async () => {
    if (query === null) return { data: null, count: 0, error: null };
    return query === failing
      ? { data: null, error: { message: SECRET } }
      : { data: rows[query], error: null };
  };
  const builder = {
    select: () => builder,
    eq: () => builder,
    is: () => builder,
    order: () => builder,
    in: () => {
      if (query === "handles") query = "lookup";
      return builder;
    },
    upsert: () => {
      query = "create profile";
      return builder;
    },
    maybeSingle: run,
    single: run,
    then: (ok: (v: unknown) => unknown, no?: (e: unknown) => unknown) => run().then(ok, no),
  };
  return builder;
}

mock.module("./supabase.js", {
  namedExports: {
    serviceClient: { from },
    anonClient: {},
    requireAuth: (req: Request, _res: Response, next: NextFunction) => {
      (req as Request & { userId?: string }).userId = "u1";
      next();
    },
  },
});
mock.module("./github.js", { namedExports: { githubUserExists: async () => true } });

const { app } = await import("./resolver.js");
let server: ReturnType<typeof app.listen>;
before(() => void (server = app.listen(0)));
after(() => void server.close());

async function get(path: string) {
  const { port } = server.address() as { port: number };
  const res = await fetch(`http://localhost:${port}${path}`);
  return { status: res.status, text: await res.text() };
}

describe("a failed query", () => {
  for (const query of ["lookup", "profile", "handles", "wallet", "create profile"] as const) {
    it(`answers /resolve with 503, not 404, when the ${query} query fails`, async () => {
      if (query === "create profile") rows.profile = null;
      assert.equal((await get("/resolve?q=github:dev")).status, 200, "resolves while the query works");
      failing = query;
      const r = await get("/resolve?q=github:dev");
      assert.equal(r.status, 503);
      assert.doesNotMatch(r.text, /secret_table|candidates/);
    });
  }

  it("answers /me with 503 and no database detail", async () => {
    assert.equal((await get("/me")).status, 200);
    failing = "wallet";
    const r = await get("/me");
    assert.equal(r.status, 503);
    assert.doesNotMatch(r.text, /secret_table/);
  });
});

it("answers the same 404 for an account without a wallet as for nobody", async () => {
  rows.wallet = null;
  const r = await get("/resolve?q=github:dev");
  assert.equal(r.status, 404);
  assert.equal(JSON.parse(r.text).candidates[0].handle, "github:dev");
  rows.lookup = [];
  assert.deepEqual(await get("/resolve?q=github:dev"), r);
});
