# Architecture

WMAdapter v2 is a single-process, self-hosted gateway. It exposes one
OpenAI-compatible HTTP surface (`/v1/*`) and one dashboard API (`/admin/*`) over
two very different backends:

- **API pools** (`tos: safe`): plain `fetch()` against provider APIs.
- **Browser sessions** (`tos: experimental/web`): Playwright drives a real chat
  console using a user-owned profile.

The design goal is that routing, resilience, streaming and error handling are
identical no matter which class of provider serves a request.

---

## Module map

```
server.ts                          process entrypoint (≈20 lines)
src/
  config.ts                        YAML/env configuration model
  contract.ts                      OpenAI DTOs, canonical messages, capabilities
  jobs.ts                          async job store (retained in memory)
  state.ts                         conversation/response state helpers
  providers.ts                     provider-neutral fallbacks and titles
  validation.ts                    HTTP payload validation (HttpError source)
  security.ts                      redaction helpers

  server/
    app/
      context.ts                   composition root: config, store, router, jobs…
      index.ts                     Express factory, middleware, route mounting
      bootstrap.ts                 HTTP server, Vite/static SPA, signals
      websocket.ts                 remote login + challenge viewports
      routes/
        health.ts                  /health, /ready
        auth.ts                    /api/auth/*, onboarding
        challenge.ts               /api/challenge/:token
        providers.ts               /admin/providers/*
        routing.ts                 /admin/categories, /admin/custom-apis
        operations.ts              /admin/combos, jobs, logs, settings
        evolution.ts               /admin/evolution, backup, security
        playground.ts              /admin/playground/*
        openai.ts                  /v1/models, chat, responses, images
    http/
      errors.ts                    OpenAI error envelope
      auth.ts                      admin guard, gateway key, cookies/CSRF
      helpers.ts                   SSE, job polling, response shaping
    store.ts                       store model, defaults, JSON persistence
    sqliteStore.ts                 SQLite backend + migration + factory
    browserDriver.ts               Playwright driver (sessions, health, turns)
    browser/
      humanize.ts                  fingerprint, typing plan, pointer paths
      selectorHealer.ts            selector chains, stream tap, DOM snapshots
    providers/
      aiStudioWeb.ts               AI Studio playground adapter
      ...
    routerV2.ts                    model selection, fallbacks, execution
    resilience.ts                  breakers, cooldowns, queue, challenges
    routing/                       task classifier, load distributor
    evolution/                     fitness telemetry and proposals
    discovery/                     provider model discovery
```

### Dependency direction

```
routes ──▶ http helpers ──▶ contract/validation
   │
   ├──▶ routerV2 ──▶ resilience ──▶ store
   │        │
   │        └──▶ browserDriver ──▶ browser/* (pure helpers)
   │
   └──▶ store (SQLite or JSON backend)
```

Rules that keep the graph acyclic and testable:

1. **Routes never instantiate services.** They receive an `AppContext` and read
   `ctx.store`, `ctx.router`, `ctx.resilience`, `ctx.jobs`, `ctx.config`.
2. **Pure logic does not import Express.** Humanization, selector resolution,
   classification and routing take plain inputs.
3. **Persistence is a backend detail.** `FileStoreRepository` owns the in-memory
   model and delegates whole-snapshot persistence to `StorePersistenceBackend`
   (SQLite or JSON).
4. **Provider-specific DOM work stays in provider modules/drivers**; the router
   only sees `ProviderResult`.

### Request lifecycle (`POST /v1/chat/completions`)

1. `routes/openai.ts` authorizes the gateway key, validates the payload and
   resolves model/combo aliases.
2. The task classifier maps the prompt to a capability bucket in < 1 ms.
3. `SmartGatewayRouter` picks candidates (combo, category, policy), applies
   breaker/cooldown/challenge gates and calls the provider driver.
4. Web turns are serialized per provider (`concurrency = 1`) with humanized
   pacing; API pools use `fetch()` with key rotation. A web provider can set
   `antiBot.maxRequestsPerMinute`, a rolling 60-second cap counted at prompt
   submission (in memory, reset on restart; 0 or unset disables it).
5. The result is streamed as SSE or returned as JSON; failures are recorded as
   telemetry and may spill over to the next candidate.

---

## Persistence

The canonical store is a single nested document with two possible backends:

| Backend | File | When |
| --- | --- | --- |
| SQLite | `data/wmadapter.db` | default on Node ≥ 22.5 (`node:sqlite`) |
| JSON | `data/store.json` | `WMADAPTER_STORE=json` or older Node |

Both encrypt secrets with AES-256-GCM (`v2:` envelope) using
`data/.master.key`. The SQLite backend writes one snapshot row per update inside
a transaction and exposes a revision counter. Legacy `store.json` files are
migrated once and kept as `store.json.pre-sqlite.bak`.

---

## Browser sessions

Human-behavior rules (pacing, warm sessions, prompt shaping, tool-text
protocol) belong exclusively to the browser path. API-key providers — Gemini,
Z.ai and custom OpenAI-compatible APIs — are management plus plain HTTP
egress: they never load Playwright, never pace turns and never receive the
tool-text bridge, because their clients use native `tool_calls`.

`PlaywrightDriver` keeps one warm persistent Chromium session per provider
profile and reuses the current chat page across turns; re-navigating to the
provider root on every request creates a new chat and is a strong automation
signal. Sessions expire after an idle period and are closed before one-off tasks
(health check, discovery, remote login) so those can own the profile. Each turn
is humanized (`browser/humanize.ts`) and the prompt is built by
`prompt/humanPrompt.ts`, which sends a single plain message verbatim and only
falls back to labelled text when tools or tool results are involved:

- stable per-profile fingerprint (UA, Client Hints, locale, timezone, viewport)
- stealth init script (`navigator.webdriver`, plugins, permissions)
- curved pointer path → composer click → per-key typing → `Enter`
- page settle detection (SPA route changes, login walls, WAF interstitials)

Challenge handling is a first-class state machine: `CHALLENGE_PAUSED` /
`NEEDS_AUTH` freeze the provider, surface a signed one-time link (streaming) or a
clear error (non-streaming), and resume the original request after verification.

---

## Extension points

| Task | Where |
| --- | --- |
| Add an HTTP endpoint | `src/server/app/routes/*` + tests |
| Add a browser provider | `src/server/providers/<name>.ts`, selector profile in `store.ts` |
| Add an API pool | `store.ts` pool shape + `routerV2` invocation |
| Change routing policy | `src/server/routing/loadDistributor.ts` |
| Add a store backend | implement `StorePersistenceBackend` |

See [DEVELOPMENT.md](DEVELOPMENT.md) for setup and conventions and
[decisions/](decisions/) for the rationale behind major choices.
