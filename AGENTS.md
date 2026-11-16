# gemini-proxy

Multi-key Gemini API reverse proxy deployed on Vercel as a single Edge Function. Its core job is spreading requests across several `GEMINI_API_KEY`s, chosen at random per request (no shared counter, since Edge instances are not shared).
Entrypoint: `api/index.ts` — named exports `GET`/`POST`/`PUT`/`DELETE` (no default export), `config.runtime = "edge"`.
There is no `vercel.json`; Vercel auto-detects `api/index.ts` as the `/api` function. No tests.

## Commands

- `bun install` — install deps (lockfile: `bun.lock`)
- `bun check` (alias `bun run typecheck`) — typecheck. tsconfig: strict, `noEmit`, `moduleResolution: bundler`, `types: ["bun"]`, `moduleDetection: force`, `allowImportingTsExtensions: true`, `noUncheckedIndexedAccess: true`.
- `bun run lint` — `oxlint` (no `.oxlintrc`; default rules)
- `bun run format` — `oxfmt`, writes in place. It also formats Markdown/JSON, so it will rewrite `AGENTS.md` and `package.json`; use `bunx oxfmt --check` to check only.
- `bunx vercel dev` — local run (no `dev` script; `server.ts` was deleted).
- `bun run vercel:deploy` — `vercel --prod`. Requires Vercel CLI auth; project is linked in `.vercel/project.json`.

## Environment

- `GEMINI_API_KEY` (required): comma-separated Gemini keys, a random one is picked per proxied request. Missing → 500 JSON error.
- `PROXY_API_KEY` (optional): if set, clients must send `x-proxy-api-key`, `x-api-key`, or `Authorization: Bearer <key>`; header stripped before forwarding.
- `GLOBAL_CONFIG` (optional): Vercel Global Config connection string (auto-set when a Global Config is linked to the project). Enables cross-instance rate-limit cooldowns.
- `GLOBAL_CONFIG_TOKEN` (optional): Vercel API token used to write cooldowns via `PATCH /v1/global-config/{id}/items`. Without it, cooldowns stay instance-local.

## Behavior

- `GET /health` or `/api/health` → `{ status: "ok", activeKeys: N }`
- All other paths proxy to `generativelanguage.googleapis.com`:
  - strips `/api` prefix, injects `/v1beta` before `/models/` paths
  - strips `host`, `x-proxy-api-key`, `x-api-key`, `authorization` headers upstream
  - sets the `key` query param (or `x-goog-api-key` header) to a randomly chosen key
  - non-JSON/error responses stream through
- Rate-limit cooldowns: a 429 benches that key for 1 hour (stored in Global Config item `gemini_rate_limited_keys` as `{ apiKey: expiryMs }`; the map is read at most once/min per edge instance, pruned on read, and the whole map is upserted on each 429 — last write wins across instances). Keys still cooling down are skipped when picking; if every key is cooling down the proxy returns 429 without calling Gemini.

## Deploy

- Vercel Edge Function. `.vercel/` holds the linked project ids and is currently committed despite `.vercel/README.txt` saying not to share it — do not add more secrets there.

## Pre-commit

- husky + lint-staged runs `bun run typecheck`, `bun run lint`, `bun run format` on staged `*.{ts,tsx,js,mjs,cjs}` before each commit.

## Commits

- Conventional commits: `feat`, `fix`, `refactor`, `doc`, `chore`, etc. (e.g. `doc: add AGENTS.md`).

## Tests

- `bun test` — runs `api/index.test.ts`, `api/cooldown.test.ts` and `api/cooldown-expiry.test.ts` (15 unit tests, all offline; `fetch` is mocked and `@vercel/global-config` is `mock.module`d). `bun test` shares module state across files, so the cooldown tests call the test-only `__resetCooldowns()` export in `beforeEach`.
- `bun test --coverage` — runs with coverage; `api/index.ts` is at 100% lines/functions.
