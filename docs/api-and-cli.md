# Control Plane API, WebSockets & CLI Reference

This document complements [docs/clients.md](clients.md) (which covers the `/v1/*` OpenAI-compatible surface) by documenting the public probes, authentication routes, `/admin/*` Control Plane API, WebSocket viewports, and the `wmadapter-v2` CLI.

---

## 1. Public, Auth & Challenge Routes

| Method & Path | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | Public | Liveness probe returning `status`, `version`, `driverMode`, and non-secret `browserProfile` |
| `GET /ready` | Public | Per-provider readiness (`HEALTHY`, `NEEDS_AUTH`, `CHALLENGE_PAUSED`, `DOM_DRIFT`, `CIRCUIT_OPEN`, `COOLDOWN`); returns `503` if no provider is `HEALTHY` |
| `GET /api/auth/status` | Public | Returns `{ onboardingRequired, authenticated, driverMode, envPasswordOverride }` |
| `POST /api/onboarding/complete` | Public (first run only) | Sets initial `adminPassword` (min 8 chars), optional `gatewayApiKey`, initial API keys, and web provider toggles; sets admin session cookie |
| `POST /api/auth/login` | Public | Verifies `password` against `WMADAPTER_ADMIN_PASSWORD` or stored `scrypt` hash; returns `{ ok, token }` and sets `wmadapter_admin_session` cookie |
| `POST /api/auth/logout` | Public | Clears the `wmadapter_admin_session` cookie |
| `GET /api/challenge/:token` | Signed 1-time token | Returns public metadata for a held challenge link (`providerId`, `pinRequired`, expiry) |
| `POST /api/challenge/:token/verify` | Signed 1-time token | Verifies optional `pin`, marks the challenge resolved, resumes the provider, and unblocks the held request |

---

## 2. Admin Control Plane API (`/admin/*`)

All `/admin/*` routes require either the `wmadapter_admin_session` cookie (from `/api/auth/login` or `/api/onboarding/complete`) or `Authorization: Bearer <adminSessionToken>`.

### Overview & Providers

| Method & Path | Purpose |
| --- | --- |
| `GET /admin/overview` | Dashboard KPIs, provider states, uptime, masked gateway key, and hourly traffic |
| `GET /admin/providers` | Lists all API pool, custom OpenAI, and web providers with status and models |
| `POST /admin/providers/:id/action` | Executes a provider action `{ action, payload }` (see below) |
| `PUT /admin/providers/:id/proxy` | Updates HTTP/HTTPS/SOCKS5 proxy `{ enabled, url, username, password }` for a web provider |
| `GET /admin/providers/:id/storage-state` | Returns decrypted Playwright `storageStateJson` for a web provider |
| `POST /admin/providers/:id/storage-state` | Imports or validates `{ storageStateJson \| cookieHeader \| sessionToken, checkOnly? }` |
| `POST /admin/providers/:id/test-chat` | Sends a short live prompt (`"Reply with OK."`) through Chrome (`PlaywrightDriver` required) |
| `POST /admin/providers/:id/discover` | Runs model discovery for any provider (`gemini_api`, `z_ai_api`, custom API, or web) |
| `POST /admin/providers/:id/models/:modelId/toggle` | Enables or disables a specific discovered model |
| `GET /admin/providers/:id/selectors` | Reads the current 7-slot `SelectorProfile` and `DOM_DRIFT` status for a web provider |
| `PUT /admin/providers/:id/selectors` | Updates or resets (`{ selectors, resetDefaults?, verify? }`) a web provider's selector chains |
| `POST /admin/providers/:id/selectors/heal` | Triggers `DOM_DRIFT` inspection & selector healing (`{ reason? }`) |
| `PUT /admin/providers/:id/ai-studio-config` | Updates `ai_studio_web` Playground flags (`enableGoogleSearchGrounding`, `enableUrlContext`, `enableCodeExecution`, `thinkingLevel`) |
| `GET /admin/api-proxy/:providerId` | Reads egress proxy status (with `hasPassword`, never plaintext) for `gemini_api`, `z_ai_api`, or a custom API ID |
| `PUT /admin/api-proxy/:providerId` | Sets egress proxy `{ enabled, url, username, password }` for an API provider |
| `POST /admin/api-keys/validate` | Probes `GET {baseUrl}/models` through the configured or draft proxy without saving or echoing keys |

Supported `POST /admin/providers/:id/action` values for `action`:
- API pools (`gemini_api`, `z_ai_api`): `add_api_key`, `update_api_key`, `remove_api_key`, `toggle_api_key`, `rotate_key`
- Web & general providers: `toggle_enabled`, `pause`, `resume`, `solve_challenge`, `simulate_challenge`, `reset_breaker`, `run_doctor`, `update_antibot`

### Routing, Custom APIs, Jobs, Logs & Settings

| Method & Path | Purpose |
| --- | --- |
| `GET /admin/categories` | Lists all 6 task category buckets (`coding`, `reasoning`, `research`, `fast`, `vision`, `image_gen`) and distribution stats |
| `PUT /admin/categories/:category` | Updates `{ policy, modelKeys, preferGroundedSearch }` for a category bucket |
| `GET /admin/distribution-stats` | Returns per-model execution counts, latency, and active sticky assignments |
| `POST /admin/custom-apis` | Adds a custom OpenAI-compatible provider `{ name, baseUrl, apiKey?, models, proxy? }` |
| `DELETE /admin/custom-apis/:id` | Removes a custom OpenAI-compatible provider and its category references |
| `POST /admin/emergency-pause` | Immediately pauses or resumes all `tos: experimental/web` providers (`{ paused: boolean }`) |
| `GET /admin/combos` | Lists routing combo chains |
| `PUT /admin/combos` | Replaces routing combo definitions (`{ combos }`) |
| `GET /admin/jobs` | Lists active and recent inference jobs |
| `POST /admin/jobs/:id/cancel` | Cancels an in-flight inference job |
| `GET /admin/logs` | Lists redacted gateway logs (filter with `?category=all\|gateway\|routing\|antibot_challenge\|...`) |
| `DELETE /admin/logs` | Clears stored gateway logs |
| `GET /admin/settings` | Returns runtime `settings`, `challengePinConfigured`, and `gatewayApiKey` |
| `PUT /admin/settings` | Updates `settings`, `newChallengePin`, or `clearChallengePin` |

### Evolution, Security, Backup & Playground

| Method & Path | Purpose |
| --- | --- |
| `GET /admin/evolution` | Returns Fitness Constitution, Fitness Score, telemetry summary, proposals, snapshots, and active challenge holds |
| `PUT /admin/evolution/constitution` | Updates `{ constitution: { weights, targets } }` |
| `POST /admin/evolution/analyze` | Runs an Evolution reflection pass immediately |
| `POST /admin/evolution/proposals/:id/approve` | Approves and applies a Tier-1 proposal (creates a rollback snapshot first; rejects Tier-2 `code_patch`) |
| `POST /admin/evolution/proposals/:id/reject` | Marks a proposal rejected |
| `POST /admin/evolution/rollback/:snapshotId` | Restores a saved `EvolutionConfigSnapshot` |
| `POST /admin/security/rotate` | Rotates the Gateway Bearer API key (`rotateGatewayKey`, `customGatewayKey`) and/or updates `newAdminPassword` |
| `GET /admin/backup` | Exports the store snapshot as JSON (secrets remain encrypted unless exported/handled per store schema) |
| `POST /admin/restore` | Restores a previously exported JSON backup |
| `POST /admin/playground/chat` | Executes a non-streaming playground chat turn through the gateway router |
| `POST /admin/playground/chat/stream` | Executes a streaming SSE turn emitting `challenge_link`, `dom_drift`, `result`, and `done` events. With `qwenTest: true`, runs the fixed Qwen chat probe and holds it for human verification when needed. |

---

## 3. WebSocket Endpoints

WebSockets share the main HTTP server port (default `3000`, or `11555`/`11556` via `wmadapter-v2 serve`):

- `WS /ws/browser-auth/:provider` — Authenticated via admin session cookie or `?token=<adminSessionToken>`. Streams live CDP JPEG frames (Playwright mode) or interactive SVG frames (Simulated mode) and relays `click`, `scroll`, `type`, `key`, `navigate`, and `finish` (saves encrypted `storageState` + runs discovery).
- `WS /ws/challenge-auth/:token` — Authenticated via the one-time `/challenge/:token` claim. Streams the verification viewport and accepts `finish` (with optional `pin`) to save `storageState` and resume the held request.
- `WS /v1/realtime` — Explicitly closes with code `1008` (`realtime_not_supported`).

---

## 4. `wmadapter-v2` CLI Reference (`bin/wmadapter.mjs`)

Install the `wmadapter-v2` symlink into `~/.local/bin` via `./install.sh` (or run directly with `node bin/wmadapter.mjs <command>`).

### Commands

| Command | Description |
| --- | --- |
| `wmadapter-v2 serve [--test]` | Starts the compiled gateway (`dist/server.js`) using `config.yaml` (default port `11555`) or `config.test.yaml` with `--test` (port `11556`, state in `.test-state/`) |
| `wmadapter-v2 status` | Queries `/health`, `/ready`, and `/api/auth/status` |
| `wmadapter-v2 setup` | Reads the initial admin password from `stdin` and calls `POST /api/onboarding/complete` |
| `wmadapter-v2 login` | Reads the admin password from `stdin` and prints a Bearer session token |
| `wmadapter-v2 providers \| overview \| jobs \| logs \| settings \| routing \| evolution` | Fetches and prints the corresponding `/admin/*` JSON view |
| `wmadapter-v2 validate PROVIDER [--stdin]` | Checks a saved `deepseek_web` token, or validates a pasted `deepseek_web` token / `qwen_web` Cookie header from `stdin` without saving (`checkOnly: true`) |
| `wmadapter-v2 save-session PROVIDER` | Reads a `deepseek_web` `userToken` or `qwen_web` Cookie header from `stdin` and stores it encrypted |
| `wmadapter-v2 test-chat PROVIDER` | Triggers `POST /admin/providers/:id/test-chat` |
| `wmadapter-v2 discover PROVIDER` | Triggers `POST /admin/providers/:id/discover` |
| `wmadapter-v2 provider-action PROVIDER ACTION [JSON_FILE\|-]` | Calls `POST /admin/providers/:id/action` with optional JSON payload from a file or `stdin` (`-`) |
| `wmadapter-v2 request METHOD /PATH [JSON_FILE\|-]` | Sends an authenticated HTTP request (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`) to `/admin/*`, `/api/*`, `/v1/*`, `/health`, or `/ready` |

### CLI Environment Variables

- `WMADAPTER_URL` — Gateway base URL for CLI requests (default `http://127.0.0.1:11555`; use `http://127.0.0.1:11556` with `serve --test`).
- `WMADAPTER_ADMIN_TOKEN` — Admin Bearer token printed by `wmadapter-v2 login`.
- `WMADAPTER_API_KEY` — Gateway Bearer key used automatically when `request` targets `/v1/*`.
