// api/index.ts
import { get } from "@vercel/global-config";

export const config = {
  runtime: "edge",
};

const TARGET_HOST = "generativelanguage.googleapis.com";

// --- Rate-limit cooldowns, shared across edge instances via Vercel Global Config ---
const COOLDOWN_ITEM = "gemini_rate_limited_keys";
const COOLDOWN_MS = 60 * 60 * 1000; // a rate-limited key rests for 1 hour
const COOLDOWN_CACHE_TTL = 60_000; // re-read Global Config at most once/min per instance

type Cooldowns = Record<string, number>; // apiKey -> expiry timestamp (ms)

let cooldowns: Cooldowns = {};
let cooldownsFetchedAt = 0;

// test-only: bun test shares module state across files
export function __resetCooldowns(): void {
  cooldowns = {};
  cooldownsFetchedAt = 0;
}

// Cached per instance: edge instances are short-lived, so this keeps Global Config
// reads at ~1/min/instance instead of 1/request.
async function readCooldowns(): Promise<Cooldowns> {
  if (Date.now() - cooldownsFetchedAt < COOLDOWN_CACHE_TTL) return cooldowns;
  let fresh: Cooldowns = {};
  try {
    fresh = (await get<Cooldowns>(COOLDOWN_ITEM)) ?? {};
  } catch {
    fresh = cooldowns; // Global Config unreadable: keep last known state
  }
  const now = Date.now();
  for (const [key, expiry] of Object.entries(fresh)) {
    if (expiry <= now) delete fresh[key]; // cooldown expired -> key usable again
  }
  cooldowns = fresh;
  cooldownsFetchedAt = now;
  return cooldowns;
}

// Best-effort write; needs a Vercel API token in GLOBAL_CONFIG_TOKEN.
// shortcut: whole-map upsert, last write wins across instances (a racing instance may retry a limited key once)
async function markRateLimited(key: string): Promise<void> {
  cooldowns[key] = Date.now() + COOLDOWN_MS;
  const token = process.env.GLOBAL_CONFIG_TOKEN;
  if (!token) return; // no write token: cooldown stays instance-local
  const id = process.env.GLOBAL_CONFIG?.match(/global-config\.vercel\.com\/([^/?]+)/)?.[1];
  if (!id) return;
  try {
    await fetch(`https://api.vercel.com/v1/global-config/${id}/items`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [{ operation: "upsert", key: COOLDOWN_ITEM, value: cooldowns }],
      }),
    });
  } catch {
    // write failed; in-memory cooldown still protects this instance
  }
}

function getHeader(req: Request, name: string): string | null {
  return req.headers.get(name);
}

// fetch() already decompresses the body, so upstream's content-encoding/length
// describe bytes we no longer have. Drop them and let the platform re-frame.
function proxyHeaders(response: Response): Headers {
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  return headers;
}

export async function handleRequest(req: Request): Promise<Response> {
  const envKeys = process.env.GEMINI_API_KEY || "";
  const GEMINI_KEYS = envKeys
    .split(",")
    .map((k: string) => k.trim())
    .filter(Boolean);

  if (GEMINI_KEYS.length === 0) {
    return new Response(
      JSON.stringify({ error: "Server Configuration Error: Missing GEMINI_API_KEY" }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }

  const PROXY_API_KEY = process.env.PROXY_API_KEY || "";

  const host = getHeader(req, "host") || "localhost";
  const rawUrl = req.url || "/";
  const requestUrl = rawUrl.startsWith("http") ? rawUrl : `https://${host}${rawUrl}`;
  const url = new URL(requestUrl);

  // 1. Health Check
  if (url.pathname === "/health" || url.pathname === "/api/health") {
    return new Response(JSON.stringify({ status: "ok", activeKeys: GEMINI_KEYS.length }), {
      headers: { "Content-Type": "application/json" },
    });
  }

  // 2. Auth Verification
  if (PROXY_API_KEY) {
    const clientKey =
      getHeader(req, "x-proxy-api-key") ||
      getHeader(req, "x-api-key") ||
      getHeader(req, "authorization")?.replace("Bearer ", "");

    if (!clientKey || clientKey !== PROXY_API_KEY) {
      return new Response(JSON.stringify({ error: "Unauthorized: Invalid proxy key" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  // 3. Normalize Path (Remove /api prefix and ensure /v1beta prefix)
  let targetPath = url.pathname.replace(/^\/api/, "");
  if (!targetPath.startsWith("/v1beta")) {
    if (targetPath.startsWith("/models/")) {
      targetPath = `/v1beta${targetPath}`;
    } else if (!targetPath.startsWith("/")) {
      targetPath = `/v1beta/${targetPath}`;
    } else {
      targetPath = `/v1beta${targetPath}`;
    }
  }

  // 4. Copy headers and strip proxy-specific auth headers
  const headers = new Headers();
  req.headers.forEach((v: string, k: string) => headers.set(k, v));

  headers.delete("host");
  headers.delete("x-proxy-api-key");
  headers.delete("x-api-key");
  headers.delete("authorization");

  // 5. Pick a random usable key (skipping keys cooling down from a recent 429)
  const cooldowns = await readCooldowns();
  const now = Date.now();
  const usableKeys = GEMINI_KEYS.filter((k) => (cooldowns[k] ?? 0) <= now);

  if (usableKeys.length === 0) {
    return new Response(JSON.stringify({ error: "All keys rate limited" }), {
      status: 429,
      headers: { "Content-Type": "application/json" },
    });
  }

  const startIndex = Math.floor(Math.random() * usableKeys.length);

  try {
    // Read body as text to safely prevent stream-hanging in Edge environments
    let body: string | undefined = undefined;
    if (req.method !== "GET" && req.method !== "HEAD") {
      body = await req.text();
    }

    for (let attempt = 0; ; attempt++) {
      const key = usableKeys[(startIndex + attempt) % usableKeys.length] ?? "";
      const attemptUrl = new URL(url);
      const attemptHeaders = new Headers(headers);
      if (attemptUrl.searchParams.has("key")) {
        attemptUrl.searchParams.set("key", key);
      } else {
        attemptHeaders.set("x-goog-api-key", key);
      }

      const search = attemptUrl.searchParams.toString();
      const targetUrl = `https://${TARGET_HOST}${targetPath}${search ? "?" + search : ""}`;

      const response = await fetch(
        new Request(targetUrl, { method: req.method, headers: attemptHeaders, body }),
      );

      if (response.status !== 429) {
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: proxyHeaders(response),
        });
      }

      // Bench this key for an hour (shared via Global Config), then try the next one
      await markRateLimited(key);
      if (attempt === usableKeys.length - 1) {
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: proxyHeaders(response),
        });
      }
      await response.body?.cancel();
    }
  } catch (err: any) {
    return new Response(
      JSON.stringify({ error: "Proxy failed", details: err?.message || "Unknown error" }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }
}

export async function GET(req: Request) {
  return handleRequest(req);
}

export async function POST(req: Request) {
  return handleRequest(req);
}

export async function PUT(req: Request) {
  return handleRequest(req);
}

export async function DELETE(req: Request) {
  return handleRequest(req);
}
