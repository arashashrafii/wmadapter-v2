# Development Guide

## Requirements

- Node.js **26+** (the supported and CI-verified runtime)
- npm 10+
- Optional: Google Chrome / Playwright Chromium for real browser sessions

```bash
git clone https://github.com/arashashrafii/wmadapter-v2.git
cd wmadapter-v2
npm install
cp .env.example .env
npm run build
npm run start:test
```

The dashboard is served at `http://127.0.0.1:11556` in test mode and
`http://127.0.0.1:11555` in product mode. `npm run dev` starts the Vite dev
server on `:3000` for UI work.

### Provider environment profile

Copy `.env.example` to `.env`; provider settings and credentials are loaded from
that file when starting with the CLI or `npm run dev`. `WMADAPTER_PROVIDER_CONFIG_SOURCE=env`
makes the environment authoritative for Gemini and Z.ai API pools, custom
OpenAI-compatible APIs, and DeepSeek, Qwen, AI Studio and Z.ai web sessions.
Empty credentials disable access to those providers instead of falling back to
credentials saved in the store. API key pools and custom APIs are JSON arrays;
web credentials are Playwright `storageState` JSON. Keep `.env` private; it is
gitignored. Set the source to `database` to return to persisted provider
configuration after the temporary environment-backed phase.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Express + Vite dev server on `:3000` |
| `npm run build` | Vite client bundle + `tsc` server build into `dist/` |
| `npm run typecheck` | Strict typecheck for server and client (`npm run lint` alias) |
| `npm test` | Unit + integration + browser tests (`node:test`) |
| `npm run start:test` | Isolated test gateway on `:11556` (state in `.test-state/`) |
| `npm run start:product` | Product gateway on `:11555` (state in `data/`) |
| `npm run format` | Prettier write |
| `npm run format:check` | Prettier check (not enforced in CI yet) |

### Environments

| | Product | Test |
| --- | --- | --- |
| Config | `config.yaml` | `config.test.yaml` |
| Port | 11555 | 11556 |
| State | `data/`, `profiles/` | `.test-state/` |
| Start | `npm run start:product` | `npm run start:test` |

Never point tests at the product state directory. See `AGENTS.md` for the
automation-oriented version of these rules.

## Tests

```bash
npm test                       # everything below
node --import tsx --test tests/store-sqlite.test.ts
node --import tsx --test tests/humanized-browser.test.ts
node --import tsx --test tests/audit-e2e.test.ts
```

- `tests/audit-e2e.test.ts` boots a real server on a free port with a temporary
  data directory and exercises auth, encryption, routing, streaming, jobs,
  challenge holds and selector healing.
- `tests/humanized-browser.test.ts` covers typing/pointer planning and (when
  Chrome exists) drives a local mock console with a real browser.
- `tests/store-sqlite.test.ts` covers migration, encryption at rest and
  concurrent writes; it skips when `node:sqlite` is unavailable.
- `tests/humanized-browser.test.ts` also covers selector snapshot readiness,
  login/challenge classification, response-tap parsing, DeepSeek token
  normalization, and provider-profile discovery using mocks.

Browser tests skip automatically when `/usr/bin/google-chrome` does not exist;
set `WMADAPTER_BROWSER_EXECUTABLE` to another Chrome binary to run them.

## Architectural conventions

1. **HTTP handlers live in `src/server/app/routes/*`.** A new endpoint belongs in
   the module that owns the resource, not in `server.ts`.
2. **Routes receive `AppContext`.** Never import the store singleton or create a
   service inside a handler.
3. **Pure logic stays pure.** Anything in `browser/`, `routing/`,
   `http/helpers.ts` should be testable without Express or a browser.
4. **Persistence changes go through the backend seam.** Implement
   `StorePersistenceBackend` instead of writing files from feature code.
5. **Provider DOM code stays below the router.** Current provider-specific
   selectors and interaction live in `browserDriver.ts` and, for AI Studio,
   `providers/aiStudioWeb.ts`. The router handles provider policy and normalized
   results, not page selectors.
6. **Errors are typed.** Throw `HttpError` with a status and message; the
   terminal handler maps it to the OpenAI error envelope.
7. **No secrets in code or logs.** Use `encryptSecret` / `decryptSecret` and the
   `redact` helpers.

### Adding an HTTP endpoint

```ts
// src/server/app/routes/things.ts
export function registerThingRoutes(app: Express, ctx: AppContext): void {
  app.get("/admin/things", (_req, res) => {
    res.json({ things: ctx.store.get().customApis });
  });
}
```

Register it in `src/server/app/index.ts` after the relevant guard and add a case
to `tests/audit-e2e.test.ts`.

### Adding a browser provider

The current implementation does not yet have one adapter interface for every
browser provider. `PlaywrightDriver` owns shared profile/session and generic
turn handling, with provider branches in that file. AI Studio has a dedicated
`AiStudioWebAdapter`; its behavior differs from the generic path. Avoid assuming
that adding a file under `providers/` alone registers a complete browser
provider.

For a future provider change, make the scope explicit and account for each
existing boundary:

1. Add the provider id, config defaults, selector slots, and hydration behavior
   in `src/server/store.ts`.
2. Identify whether the turn can use the current generic `PlaywrightDriver`
   path or requires provider-specific work. Today, provider branches are wired
   in `browserDriver.ts`, and AI Studio uses `providers/aiStudioWeb.ts`.
3. Keep pure selector planning and response parsing in page-port/data-driven
   helpers. Do not import Express, a concrete Playwright package, or a store
   singleton into those helpers.
4. Add mock-based coverage for readiness, selector fallback, submission and
   response capture. Use a local mock console for browser interaction tests
   where appropriate. Add end-to-end coverage only for the shared router or
   HTTP contract that the change affects.
5. Update provider login guidance in `src/components/ProvidersPage.tsx` and
   `docs/providers.md` when the operator flow changes.

The adapter contract and migration order proposed in
[ARCHITECTURE.md](ARCHITECTURE.md#proposed-adapter-contract) are design guidance
only. They do not describe a production interface that exists today.

## Debugging

- `GET /health` reports driver mode and the active browser identity.
- `GET /ready` lists provider states (`HEALTHY`, `NEEDS_AUTH`,
  `CHALLENGE_PAUSED`, `DOM_DRIFT`).
- Dashboard → Providers → **Doctor** runs per-provider checks.
- `WMADAPTER_HUMANIZE_SPEED=0.05` speeds up browser turns for tests.
- `scripts/diagnostics/mock-deepseek.mjs` + `e2e-humanized-turn.ts` reproduce a
  browser turn with zero provider traffic.
- `scripts/diagnostics/mock-openai.mjs` is a tiny OpenAI-compatible provider
  (models + chat + streaming + tool calls) for exercising `/v1` and clients such
  as OpenCode without a real provider.

## Commit and PR conventions

- Conventional Commits: `feat:`, `fix:`, `refactor:`, `docs:`, `test:`,
  `chore:`.
- One logical change per PR; include the tests that prove it.
- `npm run typecheck && npm test` must pass.
- Never commit `.env`, `data/`, `profiles/`, `.test-state/` or tokens.
- Update `CHANGELOG.md` for user-visible changes.

## Releasing

1. Bump `version` in `package.json`.
2. Move `Unreleased` entries to a dated section in `CHANGELOG.md`.
3. Tag: `git tag -a vX.Y.Z -m "vX.Y.Z" && git push --tags`.
4. Publish the GitHub release; CI verifies the tagged commit.
