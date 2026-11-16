import { describe, it, beforeEach, expect, mock } from "bun:test";

// In-memory stand-in for Vercel Global Config, registered before importing index.ts.
// Kept in its own file so the module-level cooldown cache starts empty.
const store: Record<string, unknown> = {};
mock.module("@vercel/global-config", () => ({
  get: async (key: string) => store[key],
}));

const { handleRequest, __resetCooldowns } = await import("./index.ts");

beforeEach(() => {
  __resetCooldowns();
  delete process.env.GEMINI_API_KEY;
  delete process.env.PROXY_API_KEY;
  for (const k of Object.keys(store)) delete store[k];
});

describe("cooldown expiry", () => {
  it("reuses a key once its cooldown expired and skips keys still cooling down", async () => {
    process.env.GEMINI_API_KEY = "old1,old2";
    store.gemini_rate_limited_keys = {
      old1: Date.now() - 1000, // expired
      old2: Date.now() + 3_600_000, // still cooling down
    };
    const usedKeys: string[] = [];
    globalThis.fetch = ((input: Request | URL) => {
      const headers = input instanceof Request ? input.headers : new Headers();
      usedKeys.push(headers.get("x-goog-api-key") ?? "");
      return Promise.resolve(new Response("ok", { status: 200 }));
    }) as unknown as typeof fetch;

    const res = await handleRequest(new Request("http://localhost/models/gemini-pro"));
    expect(res.status).toBe(200);
    expect(usedKeys).toEqual(["old1"]);
  });
});
