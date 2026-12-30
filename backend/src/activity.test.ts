// /activity over HTTP against the real resolver and store, with only Supabase
// stubbed: type and amount validation, duplicate pool rows, and which types the
// history read returns.
//
// Run: node --import tsx/esm --experimental-test-module-mocks --test src/activity.test.ts
import { describe, it, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import type { NextFunction, Request, Response } from "express";

process.env.SUPABASE_URL ??= "https://placeholder.supabase.co";
process.env.SUPABASE_ANON_KEY ??= "placeholder_anon_key";
process.env.SUPABASE_SERVICE_ROLE_KEY ??= "placeholder_service_role_key";

const inserted: Record<string, unknown>[] = [];
let insertError: { code: string } | null = null;
let stored: { type: string; token_id: number }[] = [];

mock.module("./supabase.js", {
  namedExports: {
    requireAuth: (req: Request, _res: Response, next: NextFunction) => {
      (req as Request & { userId?: string }).userId = "11111111-1111-1111-1111-111111111111";
      next();
    },
    serviceClient: {
      from: () => {
        let rows = stored;
        const query = {
          insert: async (row: Record<string, unknown>) => {
            inserted.push(row);
            return { error: insertError };
          },
          select: () => query,
          eq: () => query,
          in: (column: "type", values: string[]) => {
            rows = rows.filter((r) => values.includes(r[column]));
            return query;
          },
          order: () => query,
          limit: async (n: number) => ({ data: rows.slice(0, n), error: null }),
        };
        return query;
      },
    },
  },
});

const { app } = await import("./resolver.js");

let server: ReturnType<typeof app.listen>;
let base: string;
before(() => {
  server = app.listen(0);
  base = `http://localhost:${(server.address() as { port: number }).port}`;
});
after(() => {
  server.close();
});

async function post(body: unknown) {
  inserted.length = 0;
  const res = await fetch(`${base}/activity`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.status;
}

describe("POST /activity validation", () => {
  it("accepts the four activity types", async () => {
    insertError = null;
    for (const type of ["send", "claim", "fund", "withdraw"]) {
      assert.equal(await post({ type, amount: 5, txHash: "h" }), 200, type);
      assert.equal(inserted[0].type, type);
    }
  });

  it("rejects any other type without writing", async () => {
    insertError = null;
    for (const type of ["transact", "delete", undefined]) {
      assert.equal(await post({ type, amount: 5 }), 400, String(type));
      assert.equal(inserted.length, 0);
    }
  });

  it("accepts the largest safe integer amount", async () => {
    insertError = null;
    assert.equal(await post({ type: "fund", amount: Number.MAX_SAFE_INTEGER }), 200);
  });

  it("rejects amounts that are not positive safe integers", async () => {
    insertError = null;
    for (const amount of [0, -7, 1.5, Number.MAX_SAFE_INTEGER + 1, "5", undefined]) {
      assert.equal(await post({ type: "fund", amount }), 400, String(amount));
      assert.equal(inserted.length, 0);
    }
  });
});

describe("POST /activity duplicates", () => {
  it("succeeds quietly on a repeated pool row", async () => {
    insertError = { code: "23505" };
    for (const type of ["fund", "withdraw"]) {
      assert.equal(await post({ type, amount: 5, txHash: "h" }), 200, type);
    }
  });

  it("still fails a unique violation on send or claim rows", async () => {
    insertError = { code: "23505" };
    for (const type of ["send", "claim"]) {
      assert.equal(await post({ type, amount: 5, txHash: "h" }), 500, type);
    }
  });

  it("still fails other database errors on pool rows", async () => {
    insertError = { code: "23514" };
    assert.equal(await post({ type: "fund", amount: 5, txHash: "h" }), 500);
  });
});

describe("GET /activity", () => {
  it("returns sends and claims even behind 100 newer pool rows", async () => {
    stored = [
      ...Array.from({ length: 100 }, (_, i) => ({ type: i % 2 ? "fund" : "withdraw", token_id: 0 })),
      { type: "send", token_id: 1 },
      { type: "claim", token_id: 2 },
    ];
    const res = await fetch(`${base}/activity`);
    const { items } = (await res.json()) as { items: { type: string }[] };
    assert.deepEqual(items.map((r) => r.type), ["send", "claim"]);
  });
});
