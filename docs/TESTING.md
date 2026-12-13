# Testing

WMAdapter v2 is tested using Node.js's built-in test runner (`node --import tsx --test`) against TypeScript source files and isolated temporary directories.

> **Note:** Legacy Python v1 test and install docs have been superseded and archived in [docs/archive/](archive/README.md).

## Setup & Typechecking

Install dependencies with npm (the repository does not pin a lockfile):

```bash
npm install
npm run typecheck
```

`npm run typecheck` (also aliased as `npm run lint`) runs strict TypeScript checks across both the server (`tsconfig.json`) and React client (`tsconfig.client.json`).

## Running the Test Suite

Run all suites:

```bash
npm test
```

Individual test files under `tests/`:

| Test file | Coverage |
| --- | --- |
| `tests/audit-e2e.test.ts` | Boots a full server on an ephemeral port; verifies onboarding, auth cookies, encryption, routing, SSE streaming, async jobs, challenge links, and selector healing |
| `tests/humanized-browser.test.ts` | Typing/pointer cadence planning and humanized browser turns against a local mock console |
| `tests/store-sqlite.test.ts` | SQLite persistence, one-time `store.json` migration, encryption at rest, concurrent writes, and `WMADAPTER_STORE=json` fallback |
| `tests/api-keys.test.ts` | API key validation (`POST /admin/api-keys/validate`) and per-provider proxy paths |
| `tests/human-prompt.test.ts` | Humanized prompt construction and history budget trimming |
| `tests/web-protocol.test.ts` | Tool-call extraction (`<tool_call>`, DeepSeek tokens, DSML, Qwen XML, fenced/bare JSON) and output normalization |
| `tests/router-web-budget.test.ts` | Web prompt character budgeting and tool-call round-trip validation |
| `tests/web-repair.test.ts` | Single-retry safe repair on empty post-tool replies or malformed tool protocol |

Run a single test file:

```bash
node --import tsx --test tests/audit-e2e.test.ts
```

Live Chrome tests automatically skip when `/usr/bin/google-chrome` is absent; set `WMADAPTER_BROWSER_EXECUTABLE=/path/to/chrome` to run them against a custom binary.

## Isolated Manual Test Server & Diagnostics

To exercise a long-running local gateway without touching `data/` or `profiles/`:

```bash
npm run build
npm run start:test
```

This starts the server on `http://127.0.0.1:11556` using `config.test.yaml` and persists state under `.test-state/`.

Diagnostic scripts under `scripts/diagnostics/` let you verify browser turns and OpenAI clients without live upstream traffic:

- `scripts/diagnostics/mock-deepseek.mjs` + `scripts/diagnostics/e2e-humanized-turn.ts` — exercises a full humanized browser turn against a local mock console.
- `scripts/diagnostics/mock-openai.mjs` — lightweight OpenAI-compatible mock server for testing `/v1` routing and coding clients.
