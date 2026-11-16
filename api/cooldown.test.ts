import { describe, it, beforeEach, expect, mock } from "bun:test";

// In-memory stand-in for Vercel Global Config, registered before importing index.ts.
const store: Record<string, unknown> = {};
mock.module("@vercel/global-config", () => ({
  get: async (key: string) => store[key],
}));

const { handleRequest, __resetCooldowns } = await import("./index.ts");

const setEnv = (keys: Record<string, string>) => {
  for (const [k, v] of Object.entries(keys)) {
    process.env[k] = v;
  }
};

function urlOf(input: Request | URL): string {
  return input instanceof Request ? input.url : String(input);
}

// Routes Global Config traffic to `store` and Gemini calls to `gemini`.
// Returns the captured Vercel API PATCH bodies.
function mockFetch(gemini: (input: Request | URL) => Response) {
  const patches: Array<{ items: Array<{ operation: string; key: string; value: unknown }> }> = [];
  globalThis.fetch = ((input: Request | URL, init?: RequestInit) => {
    const url = urlOf(input);
    if (url.startsWith("https://global-config.vercel.com")) {
      return Promise.resolve(new Response(JSON.stringify(store), { status: 200 }));
    }
    if (url.startsWith("https://api.vercel.com") && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as (typeof patches)[number];
      patches.push(body);
      for (const item of body.items) {
        if (item.operation === "upsert" || item.operation === "create")
          store[item.key] = item.value;
      }
      return Promise.resolve(new Response(JSON.stringify({ status: "ok" })));
    }
    return Promise.resolve(gemini(input));
  }) as unknown as typeof fetch;
  return patches;
}

beforeEach(() => {
  __resetCooldowns();
  delete process.env.GEMINI_API_KEY;
  delete process.env.PROXY_API_KEY;
  delete process.env.GLOBAL_CONFIG_TOKEN;
  for (const k of Object.keys(store)) delete store[k];
});

describe("rate limit cooldowns", () => {
  it("returns 429 without calling Gemini when every key is cooling down", async () => {
    setEnv({ GEMINI_API_KEY: "limited1,limited2" });
    store.gemini_rate_limited_keys = {
      limited1: Date.now() + 3_600_000,
      limited2: Date.now() + 3_600_000,
    };
    let geminiCalls = 0;
    mockFetch(() => {
      geminiCalls += 1;
      return new Response("x", { status: 200 });
    });

    const res = await handleRequest(new Request("http://localhost/models/gemini-pro"));
    expect(res.status).toBe(429);
    expect(geminiCalls).toBe(0);
  });

  it("saves every 429 key to Global Config for one hour", async () => {
    setEnv({
      GEMINI_API_KEY: "mark1,mark2",
      GLOBAL_CONFIG: "https://global-config.vercel.com/gc1?token=t",
      GLOBAL_CONFIG_TOKEN: "vercel-token",
    });
    const patches = mockFetch(() => new Response("rate limited", { status: 429 }));

    const res = await handleRequest(new Request("http://localhost/models/gemini-pro"));
    expect(res.status).toBe(429);

    const value = patches[patches.length - 1]?.items[0]?.value as Record<string, number>;
    expect(value.mark1).toBeGreaterThan(Date.now() + 3_500_000);
    expect(value.mark2).toBeGreaterThan(Date.now() + 3_500_000);
  });
});
