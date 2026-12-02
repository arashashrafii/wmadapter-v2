# Agent Guide

This repository is intended to be worked on by humans **and** coding agents.
Read this file before changing code; it encodes the boundaries that keep the
project maintainable.

## What this project is

A single-process, self-hosted OpenAI-compatible gateway (`/v1/*`) plus a React
control plane (`/admin/*`). Requests are served either by official API pools
(`fetch`) or by humanized Playwright browser sessions against chat consoles.

## Environment rules

- **Product** uses `config.yaml` on port **11555** with state in `data/` and
  `profiles/`. Only start it for final verification or real use.
- **Test** uses `config.test.yaml` on port **11556** with state in `.test-state/`.
  Run tests and checks against the test environment:
  `npm run start:test` (or `node bin/wmadapter.mjs serve --test`).
- Never write to `data/`, `profiles/`, `.test-state/secrets` from tests or
  agents. Never commit `.env`, tokens, cookies or browser profiles.
- Do not run the product server to "see if it works"; use the test environment.

## Commands

```bash
npm ci                 # install exact dependencies
npm run typecheck      # server + client strict typecheck (CI gate)
npm run build          # Vite client + tsc server
npm test               # node:test suites (CI gate)
npm run start:test     # isolated gateway on 127.0.0.1:11556
```

## Architecture map (where changes belong)

| Area | Location |
| --- | --- |
| Process entrypoint (thin) | `server.ts` |
| Composition root | `src/server/app/context.ts` |
| Express factory / middleware | `src/server/app/index.ts` |
| HTTP features | `src/server/app/routes/*.ts` |
| Admin/gateway auth, error envelope, SSE helpers | `src/server/http/` |
| WebSocket remote login | `src/server/app/websocket.ts` |
| Process bootstrap / shutdown | `src/server/app/bootstrap.ts` |
| Provider routing, fallbacks, execution | `src/server/routerV2.ts`, `src/server/routing/` |
| Resilience (breakers, queue, challenges) | `src/server/resilience.ts` |
| Browser driver and humanization | `src/server/browserDriver.ts`, `src/server/browser/` |
| Provider-specific adapters | `src/server/providers/` |
| Persistence (SQLite/JSON) | `src/server/sqliteStore.ts`, `src/server/store.ts` |
| Dashboard UI | `src/components/`, `src/App.tsx`, `src/api/` |
| Tests | `tests/*.test.ts`, `scripts/diagnostics/` |

Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## Non-negotiable conventions

1. New HTTP endpoints go in an existing `src/server/app/routes/*.ts` module and
   receive `AppContext`; do not add routes to `server.ts` and do not import the
   store singleton into a route.
2. Keep pure logic (selectors, typing plans, classification, routing) free of
   Express and browser imports so it stays unit-testable.
3. Persistence goes through the store repository/backend seam. Do not read or
   write state files directly from feature code.
4. Typed errors only: throw `HttpError` (or the domain errors the error handler
   knows) and let the terminal handler shape the response.
5. Secrets: use `encryptSecret`/`decryptSecret`; never log tokens. Redact before
   writing diagnostics.
6. Every behavior change needs a test. Browser flows need a mock-based test
   (`tests/humanized-browser.test.ts` pattern) or the diagnostics scripts.
7. Keep the DeepSeek `userToken` envelope
   `{"value":"<token>","__version":"0"}` — a bare token logs the browser out.

## Definition of done

- `npm run typecheck` and `npm test` pass.
- `npm run build` succeeds.
- No new files in `data/`, `profiles/`, `.test-state/`, `dist/` are staged.
- `CHANGELOG.md` updated for user-visible changes.
- Public docs updated when routes, env vars or provider behavior change.
