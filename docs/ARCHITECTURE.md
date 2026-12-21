# Architecture

WMAdapter v2 is a single-process, self-hosted gateway. It exposes one
OpenAI-compatible HTTP surface (`/v1/*`) and one dashboard API (`/admin/*`) over
two very different backends:

- **API pools** (`tos: safe`): plain `fetch()` against provider APIs.
- **Browser sessions** (`tos: experimental/web`): Playwright drives a real chat
  console using a user-owned profile.

The gateway shares its request envelope and routing/resilience services across
provider classes. Execution details remain provider-specific where the upstream
transport or browser flow requires it.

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
      webProtocol.ts               web tool-call and visible-text parsing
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
4. Browser work is serialized by profile. The generic browser turn uses
   humanized pacing, while AI Studio uses its adapter's fill/click flow. API
   pools use `fetch()` with key rotation. A web provider can set
   `antiBot.maxRequestsPerMinute`, a rolling 60-second cap counted at prompt
   submission (in memory, reset on restart; 0 or unset disables it).
5. The result is streamed as SSE or returned as JSON; failures are recorded as
   telemetry and may spill over to the next candidate.

---

## Persistence

The canonical store is a single nested document with two possible backends:

| Backend | File | When |
| --- | --- | --- |
| SQLite | `data/wmadapter.db` | default on supported Node 26 (`node:sqlite`) |
| JSON | `data/store.json` | `WMADAPTER_STORE=json` or fallback when SQLite is unavailable |

Both encrypt secrets with AES-256-GCM (`v2:` envelope) using
`data/.master.key`. The SQLite backend writes one snapshot row per update inside
a transaction and exposes a revision counter. Legacy `store.json` files are
migrated once and kept as `store.json.pre-sqlite.bak`.

---

## Browser-backed providers

The browser path shares session and routing machinery, while its websites have
provider-specific selectors, submission formats, and response extraction. A
common `BrowserDriver` interface does not imply identical provider flows.

### Current responsibility boundaries

| Boundary | Current owner | Responsibility |
| --- | --- | --- |
| Provider configuration | `src/server/store.ts` | `StoredWebProviderConfig` contains provider id, login URL, models, profile directory, proxy, encrypted saved storage state, selector profile, anti-bot settings, and optional AI Studio playground settings. Defaults and hydration live here. |
| Routing and provider policy | `src/server/routerV2.ts` and `src/server/resilience.ts` | Selects provider/model, budgets prompts, prepares web tool bridging, reserves dispatch capacity, invokes the driver, records outcomes, and handles retry, healing, challenge, and fallback decisions. It should not own DOM selectors. |
| Browser lifecycle and shared flow | `src/server/browserDriver.ts` | Implements `BrowserDriver`, opens or attaches to Chromium, restores state, serializes profile operations, reuses pages, checks readiness, discovers models, and implements generic browser inference. It currently contains provider-specific branches. |
| Provider-specific flow | `src/server/providers/aiStudioWeb.ts` and branches in `browserDriver.ts` | AI Studio has a dedicated adapter. DeepSeek, Qwen, and Z.ai use the shared driver path with provider-specific selector and response handling in the driver. |
| Selector and response primitives | `src/server/browser/selectorHealer.ts` | Defines page-shaped interfaces, selector fallback and visibility checks, sanitized DOM snapshots, selector proposals and verification, login/challenge detection, and response interception/parsing. The driver supplies the live page. |
| Humanized interaction | `src/server/browser/humanize.ts` | Provides deterministic/random pacing, typing and pointer plans, fingerprint construction, and init-script generation. It uses narrow page interfaces and does not own Express or router policy. |
| Web response protocol | `src/server/providers/webProtocol.ts` | Pure tool-marker extraction and visible-text normalization, separate from DOM access. |

`PlaywrightDriver` serializes work by profile. It uses a Playwright-owned
persistent context for most providers. Qwen can attach to an independently
launched Chromium over CDP when the configured proxy does not need credentials
that CDP cannot pass. State restoration is provider-aware. DeepSeek imports its
canonical `userToken` envelope, AI Studio and Z.ai import saved origin local
storage, and Qwen's shared CDP profile remains the sign-in source of truth.

### Provider flow differences

| Provider | Turn and selector path | Response/model behavior evidenced in code |
| --- | --- | --- |
| DeepSeek Web | Shared driver with DeepSeek composer and send fallbacks, plus readiness and challenge checks. Saved token state is normalized to the provider's required envelope. | Waits for a new rendered `.ds-markdown` answer and correlates submission status through the response tap. Endpoint matching is DeepSeek-specific. |
| Qwen Web | Shared generic driver with its selector profile and humanized typing/send sequence. Its browser may use an external CDP profile. | Endpoint matching is Qwen-specific. Login, model discovery, and session ownership are checked against the active profile. |
| Google AI Studio Web | `AiStudioWebAdapter` is invoked directly by `PlaywrightDriver`. It resolves prompt/send selectors, attempts model-picker selection, applies playground toggles, and builds its own role-labelled prompt. | Network response capture is primary, with response-container DOM text as fallback. Settings cover grounding, URL context, code execution, and thinking level. Its launch arguments also have an AI Studio-specific addition. |
| Z.ai Web | Shared generic driver with its selector profile and humanized typing/send sequence. | Endpoint matching is Z.ai-specific. Saved origin storage is restored from encrypted saved state. |

These rows describe implementation paths. They do not assert that every
provider supports every configured feature equally. AI Studio builds its prompt
inside its adapter. The generic driver uses the router-provided budgeted prompt
when present and otherwise builds a human prompt.

### Prompt to response

1. `SmartGatewayRouter` selects a web provider and model, budgets history,
   prepares the web tool bridge, and passes `promptText`, `conversationId`, and a
   dispatch callback to `BrowserDriver.infer`.
2. `PlaywrightDriver` owns the profile queue and session, navigating when the
   page is not ready for the configured provider origin. Generic turns run
   readiness and challenge checks. AI Studio then takes its adapter path.
3. The generic flow resolves a visible prompt anchor, enters text using
   humanization helpers, and submits through a visible send control or keyboard
   fallback. AI Studio fills and clicks through its adapter.
4. Provider-specific capture returns a `ProviderResult`. The web inference
   wrapper in `src/server/providersV2.ts`, called by the router, parses
   supported tool markers with `webProtocol.ts`, validates structured output,
   and may request a repair or try another candidate.
5. Selector drift can trigger a sanitized snapshot, selector proposal, and live
   verification before a proposal is stored or applied under the configured
   evolution policy. Login and challenge results flow through resilience and
   manual verification.

Model discovery is provider-aware in `PlaywrightDriver`. It reads provider DOM
locations, merges observed ids with the provider fallback catalog, and marks
results as live, default, or cached in the model-discovery layer. Selector
verification is separate from model discovery and chat inference.

### Test seams

- Store/config defaults and hydration are plain data functions in `store.ts`.
- `humanize.ts` accepts deterministic random sources and narrow mouse/keyboard
  interfaces. `tests/humanized-browser.test.ts` covers plans and helper
  behavior, with a local mock-console real-browser test when Chrome is
  available.
- `selectorHealer.ts` exposes functions over page-shaped objects, snapshots,
  selector maps, and response events. Mock SPA hydration, login/challenge
  states, fallback chains, and complete versus truncated response streams.
- `AiStudioWebAdapter` accepts a page interface and provider config, allowing
  selector/model/toggle/capture behavior to be mock-tested without Express.
- `webProtocol.ts` is pure string/schema processing. Test provider response
  parsing without a browser.
- `routerV2.ts` can be exercised through driver/service fakes in integration
  tests. Keep selectors and provider DOM details out of those tests unless the
  router contract itself is under test.

### Proposed adapter contract

This is a proposal, not an implemented interface. Keep profile ownership,
authentication/session restoration, queueing, and router policy at the existing
driver/service boundary. A provider chat adapter should receive provider config,
a narrow page port, selected model, already-budgeted prompt, and typed request
options. It should return the existing `ProviderResult` and report dispatch at
the actual submission boundary. Optional operations such as model discovery or
selector capture should be capabilities, rather than required methods that each
adapter must fake.

Pure selector planning and response-protocol functions should accept plain data
and page ports only. They must not import Express, the store singleton, or a
concrete Playwright package. The production driver can adapt a Playwright page
to those ports, while tests supply small mocks. This keeps provider-specific
interaction testable without pretending provider flows are identical.

### Phased migration proposal

No production refactor is part of this documentation change. A later migration
could proceed as small, independently testable PRs:

1. **Freeze current contracts.** Add focused mock tests around existing
   adapter/page boundaries and record dispatch/output behavior. This has no
   dependency on moving a provider.
2. **Extract generic page ports and selector helpers.** Preserve driver
   behavior and prove parity with unit tests. Depends on phase 1.
3. **Move AI Studio wiring behind the agreed adapter boundary.** Its adapter
   already exists, making this a bounded integration step. Depends on phase 2.
4. **Move DeepSeek DOM and response special cases into an adapter.** Keep token
   restoration and submission correlation covered. Depends on phases 2 and 3's
   interface.
5. **Move Qwen and Z.ai branches behind the same boundary.** Retain their
   distinct session, selector, and endpoint behavior. Depends on phase 4's
   interface and provider-specific fixtures.
6. **Remove obsolete branches and update docs.** Only after each adapter has
   parity coverage and Node 26 CI passes. Depends on phases 3 through 5.

Each phase should be a small PR with no public `/v1/*` surface change. Do not
add a universal selector or transport abstraction until provider fixtures
establish a shared contract.

---

## Extension points

| Task | Where |
| --- | --- |
| Add an HTTP endpoint | `src/server/app/routes/*` + tests |
| Add or change browser-provider behavior | provider config/profile in `store.ts` and current driver/adapter flow, with mock-based browser tests |
| Add an API pool | `store.ts` pool shape + `routerV2` invocation |
| Change routing policy | `src/server/routing/loadDistributor.ts` |
| Add a store backend | implement `StorePersistenceBackend` |

See [DEVELOPMENT.md](DEVELOPMENT.md) for setup and conventions and
[decisions/](decisions/) for the rationale behind major choices.
