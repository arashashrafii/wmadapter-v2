# WMAdapter V2

**An OpenAI-compatible AI Gateway & Web Control Plane unifying official free-tier API pools and resilient Playwright browser sessions.**

[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![React](https://img.shields.io/badge/React-Control%20Plane-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Playwright](https://img.shields.io/badge/Playwright-1.52-2EAD33?logo=playwright&logoColor=white)](https://playwright.dev/)
[![Docker](https://img.shields.io/badge/Docker-Compose%20Ready-2496ED?logo=docker&logoColor=white)](docker-compose.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](#license)

---

## Table of Contents

- [What is WMAdapter v2?](#what-is-wmadapter-v2)
- [Key Features](#key-features)
- [Architecture](#architecture)
- [Quick Start](#quick-start)
- [Supported Endpoints & Clients](#supported-endpoints--clients)
- [Simulation Mode vs. Real Playwright Mode](#simulation-mode-vs-real-playwright-mode)
- [Documentation](#documentation)
- [Security & Terms of Service Notice](#security--terms-of-service-notice)
- [Screenshots](#screenshots)
- [Contributing](#contributing)

---

## What is WMAdapter v2?

Free-tier developer APIs (Google AI Studio, Z.ai, NVIDIA NIM, Groq, OpenRouter) give generous quotas with strict RPM/RPD limits, while browser-only AI playgrounds (DeepSeek Web, Qwen Web, Z.ai Web, Google AI Studio Playground) offer powerful capabilities without standard OpenAI endpoints.

**WMAdapter v2** bridges both worlds behind a single, self-hosted **OpenAI-compatible gateway (`/v1/*`)** and a **100% browser-driven Control Plane UI** on port `3000`. Coding agents such as **OpenCode**, **dsh**, **Hermes**, **Pi**, and **OMP** connect once using standard OpenAI base URLs and Bearer keys, while WMAdapter handles task classification, API key rotation, fallback routing, anti-bot resilience, remote Captcha resolution, and DOM self-healing automatically.

---

## Key Features

- **100% Web UI Control Plane & Password-Protected Vault**
  Set your Admin dashboard password on first run, then configure your Gateway Bearer key (`wm_live_...`), API pools, browser logins, routing policies, and backups directly in the React Control Plane — **zero manual YAML editing** required. All secrets are encrypted at rest with **AES-256-GCM** in `data/wmadapter.db` (or `data/store.json` when `WMADAPTER_STORE=json`).
- **Multi-Provider Pool (`tos: safe` + `tos: experimental/web`)**
  - **Official & OpenAI-Compatible APIs (`tos: safe`):**
    - **Google Gemini Free API Pool (`gemini_api`):** `gemini-4-hydrogen`, `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.5-flash-lite` with multi-key RPM/RPD rotation.
    - **Z.ai Official Free API Pool (`z_ai_api`):** `glm-4.7-flash`, `glm-4.5-flash`, `glm-4.6v-flash`.
    - **Custom OpenAI-Compatible APIs:** 1-click UI presets for **NVIDIA NIM**, **Groq**, and **OpenRouter**, plus any custom OpenAI endpoint with live `/models` discovery.
  - **Browser-Backed Providers (`tos: experimental/web`):**
    - **DeepSeek Web (`deepseek_web`):** `deepseek-chat`, `deepseek-reasoner`.
    - **Qwen Web (`qwen_web`):** `qwen-chat`, `qwen3.7-plus`, `qwen3.8-max`, `qwen3.8-omni-flash`. Live image generation is not implemented yet.
    - **Z.ai Web (`z_ai_web`):** `glm-5.3`, `glm-5.3-flash`, `glm-5.2`.
    - **Google AI Studio Web (`ai_studio_web`):** `gemini-4-hydrogen-web`, `gemini-3.8-pro-web`, `gemini-3.8-flash-web`, `gemini-4-pro-preview-web` with Playground controls (**Search Grounding**, **URL Context**, **Code Execution**, **Thinking Level** `low`/`medium`/`high`).
- **Zero-Latency Task Classifier & Smart Category Load Distributor**
  Routes `auto/smart` requests in **< 1 ms** (zero LLM calls) into `coding`, `reasoning`, `research`, `fast`, `vision`, or `image_gen` buckets governed by `sticky-spillover`, `least-loaded`, `round-robin`, or `api-first-then-web` policies — plus explicit combos like `auto/coding-free` and `coding/safe-api`.
- **3-Layer Resilience & Humanized Web Queues**
  Per-provider circuit breakers (`CLOSED` -> `OPEN` -> `HALF_OPEN`), exponential `429` cooldowns + per-model lockouts, consecutive turn-streak caps, serialized concurrency=1 humanized turn jitter, and an instant **Emergency Pause All Web Providers** switch.
- **Anti-Detect Humanized Browser Turns**
  Every web turn is driven the way a person drives a chat console: a coherent per-profile Chrome fingerprint (UA + Client Hints + locale + timezone + viewport, persisted in `profiles/<provider>/.wmadapter-fingerprint.json`), an init script that removes `navigator.webdriver`, headless plugin gaps and permission quirks, curved pointer paths with hover dwell, key-by-key typing with realistic cadence (`Shift` for shifted keys, `Shift+Enter` for newlines, think-pauses between words), a verified composer write, and `Enter` on a focused composer before any button fallback. Long agent prompts are typed for a stretch and pasted for the remainder. See [Humanized browser turns](#humanized-browser-turns).
- **Simple by Default, Detailed on Demand**
  The Overview answers "is it healthy, how many requests came back, what broke?"
  in one chart. Routing presents a single endpoint with one default model and a
  policy per task, with combo editing collapsed. Clients switches every client
  between *all combos* and *one model* with one control. Question-mark help is
  available on every page and section.
- **API Key Validation & Per-Provider Egress Proxies**
  Every API-key provider (Gemini pool, Z.ai pool, custom OpenAI-compatible) can route
  through its own HTTP/SOCKS egress proxy, with encrypted proxy passwords. **Test key**
  performs one authenticated model-list call through the same proxy path used for chat
  and reports status, latency, egress and an actionable failure reason — without ever
  echoing the key.
- **Human-in-the-Loop Challenge Link Pause & Auto-Resume**
  When a browser session hits a Captcha, Cloudflare Turnstile, or login wall mid-stream, WMAdapter freezes that provider's queue, emits a signed one-time **`/challenge/:token`** URL into the open SSE stream, keeps the HTTP connection alive with keepalive heartbeats, and auto-resumes the exact request once you solve the challenge in the remote WebSocket viewport.
- **Self-Healing DOM Selector Engine (`DOM_DRIFT` + Network Stream Tap)**
  Captures upstream SSE/JSON responses directly via `attachResponseInterceptor` before DOM fallback, distinguishes upstream UI updates (`DOM_DRIFT`) from Captchas/429s, inspects a `< 4 KB` sanitized interactive DOM snapshot using an official API model (e.g., `gemini-4-hydrogen`), and verifies `count === 1`, `visible`, and `enabled` before patching.
- **Goal-Driven Evolution Center with Mandatory Approval & 1-Click Rollback**
  Computes a weighted **Gateway Fitness Score** across Anti-Bot Safety, Tool-Call Accuracy, Latency, and ToS Compliance, generates Tier-1 config/prompt/selector proposals (plus strictly read-only Tier-2 `code_patch` unified diffs), and creates automatic pre-apply snapshots with **1-click Rollback**.

---

## Architecture

```mermaid
flowchart LR
  Clients["Coding Clients & SDKs\n(OpenCode · dsh · Hermes · Pi · OMP)"] -->|"/v1/chat/completions · /v1/responses · /v1/images"| Gateway

  subgraph Gateway["WMAdapter v2 Server (Express + WS :3000)"]
    Classifier["Task Classifier (<1ms)\n& Context Budget Trimmer"]
    Distributor["Category Load Distributor\n& Routing Combos"]
    Resilience["3-Layer Resilience\n(Breaker · Cooldown · Challenge Freeze)"]
    Challenge["Challenge Link Manager\n(/challenge/:token + SSE Stream-Hold)"]
    Healer["Selector Healer + Network Tap\n(DOM_DRIFT Recovery)"]
  end

  Classifier --> Distributor --> Resilience
  Resilience -->|"fetch() · tos: safe"| APIPools["Official & Custom API Pools\nGemini Free · Z.ai Free · NIM · Groq · OpenRouter"]
  Resilience -->|"Concurrency=1 + Jitter · tos: experimental/web"| Driver["PlaywrightDriver / SimulatedBrowserDriver\nDeepSeek · Qwen · Z.ai · AI Studio Web"]
  Driver <--> Healer
  Driver -->|"Captcha / Login Wall"| Challenge
```

Deep dive: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

### Project layout

```
server.ts                     thin entrypoint
src/
  App.tsx                     React control plane root
  api/                        Control plane API client
  components/                 dashboard pages and shared UI
  server/
    app/
      routes/                 one module per HTTP feature
      context.ts              composition root (AppContext)
      index.ts                Express factory + route mounting
      bootstrap.ts            server start, SPA, shutdown
      websocket.ts            remote login / challenge viewports
    http/                     auth guards, error envelope, SSE helpers
    browser/                  humanized input, selector healing
    providers/                provider-specific adapters
    routerV2.ts               model selection + execution
    resilience.ts             breakers, queue, challenges
    sqliteStore.ts            SQLite backend + migration
    store.ts                  store model + JSON backend
  contract.ts                 OpenAI DTOs and canonical messages
tests/                        node:test suites (gateway, browser, store)
scripts/diagnostics/          mock console and browser diagnostics
docs/                         architecture, development, ADRs, providers
```

---

## Quick Start

### Install locally

Requirements are Bash, npm, and Node.js 20.19+ on the 20.x line or 22.12+.
From the checkout, run:

```bash
./install.sh
wmadapter-v2 serve
```

The installer builds the project, creates `config.yaml` on first install,
and links `wmadapter-v2` into `~/.local/bin`. It prints the initial setup commands.
Use `./install.sh --with-browser` to install Playwright Chromium. To use
an existing Chrome installation, set `WMADAPTER_BROWSER_EXECUTABLE` to its
executable path before starting the gateway.

If no browser is found, web providers can return simulated replies. For web
providers, verify that `/health` reports `"driverMode":"playwright"`. For an
official API provider, verify a request to an explicit model using a configured key.
See [startup verification](docs/STARTUP_VERIFICATION.md).

### Manage from the shell

Run first-time setup using the instructions printed by the installer, then
authenticate with the dashboard password:

```bash
read -rsp 'Dashboard password: ' password; printf '\n'
WMADAPTER_ADMIN_TOKEN="$(printf '%s' "$password" | wmadapter-v2 login)"
export WMADAPTER_ADMIN_TOKEN
unset password

wmadapter-v2 providers
wmadapter-v2 validate deepseek_web
wmadapter-v2 test-chat deepseek_web
wmadapter-v2 jobs
wmadapter-v2 logs
```

To import a new DeepSeek token, use the same hidden input pattern and pipe it
to `wmadapter-v2 save-session deepseek_web`. For Qwen, use `qwen_web` and paste
the Cookie header value. Run `wmadapter-v2 help` for the other commands. The
`request` command covers the HTTP admin and gateway APIs, including provider
settings, routing, jobs, Evolution, backups, and completions:

```bash
wmadapter-v2 request GET /admin/distribution-stats
wmadapter-v2 request PUT /admin/providers/deepseek_web/proxy proxy.json
wmadapter-v2 request POST /v1/chat/completions request.json
```

Use `WMADAPTER_API_KEY` for authenticated `/v1` requests. Interactive browser
sign-in and human verification remain available in the dashboard. For a test
gateway, run `wmadapter-v2 serve --test` and set
`WMADAPTER_URL=http://127.0.0.1:11556` in the client terminal.

### Option A: Local Development

Requirements: **Node.js 20.19+ or 22.12+** and `npm`.

```bash
git clone https://github.com/arashashrafii/wmadapter-v2.git
cd wmadapter-v2
npm install
cp .env.example .env
npm run dev
```

> **Optional (Real Local Browser Mode):** `npm run dev` boots in **Simulation Mode** (`driverMode: "simulated"`) when Chromium is absent. To drive real browser sessions locally instead of Docker, also install Playwright & Chromium:
> ```bash
> npm install --no-save playwright && npx playwright install chromium
> ```

For a compiled production build locally:

```bash
npm run build
npm start
```

Open **`http://localhost:3000`** in your browser.

---

### Option B: Production VPS Deployment (Docker Compose)

The included `Dockerfile` packages `mcr.microsoft.com/playwright:v1.52.0-noble` with Chromium, `xvfb-run`, `shm_size: "1gb"`, and persistent volumes (`./data`, `./profiles`).

```bash
git clone https://github.com/arashashrafii/wmadapter-v2.git
cd wmadapter-v2
cp .env.example .env
# Optional: set WMADAPTER_PUBLIC_BASE_URL=https://ai.yourdomain.com in .env
docker compose up -d --build
```

Verify the running gateway:

```bash
curl http://127.0.0.1:3000/health
curl http://127.0.0.1:3000/ready
```

Full reverse proxy (Tailscale Serve / Caddy / Nginx SSE & WebSocket) and proxy setup: [docs/vps-deployment.md](docs/vps-deployment.md)

---

### First-Run Setup

1. Navigate to **`http://localhost:3000`** (or your HTTPS domain).
2. **Set Admin Dashboard Password:** On first launch, only set and confirm an administrator password (at least 8 characters) to lock the Control Plane and initialize `data/wmadapter.db`.
3. **Configure Everything Inside the Dashboard:** Once logged in, configure your API keys (`gemini_api`, `z_ai_api`, NVIDIA NIM, Groq, OpenRouter), browser logins (`DeepSeek Web`, `Qwen Web`, `Z.ai Web`, `AI Studio Web`), Gateway Bearer key (`wm_live_...`), and routing policies from **Providers & Auth**, **Clients & Snippets**, and **Logs & Settings**.

---

## Supported Endpoints & Clients

### Gateway Endpoints

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | Public | Liveness probe returning `status`, `version`, and active `driverMode` (`playwright` or `simulated`) |
| `GET /ready` | Public | Per-provider readiness state (`HEALTHY`, `NEEDS_AUTH`, `CHALLENGE_PAUSED`, `DOM_DRIFT`, `CIRCUIT_OPEN`, `COOLDOWN`) |
| `GET /v1/models` | Bearer | Lists active virtual auto aliases (`auto/smart`, `auto/*`), enabled combos, and discovered models |
| `POST /v1/chat/completions` | Bearer | OpenAI Chat Completions with SSE streaming, tool-call bridging, keepalives, and Stream-Hold |
| `POST /v1/opencode/chat/completions` | Bearer | OpenCode-compatible chat completion alias |
| `POST /v1/completions` | Bearer | Legacy prompt completions endpoint |
| `POST /v1/responses` | Bearer | Stateful Responses API (`conversation_id` / `previous_response_id`) |
| `POST /v1/images`, `POST /v1/images/generations` | Bearer | Image generation contract; returns 501 because no live image flow exists yet |
| `GET /v1/jobs/:request_id`, `GET /v1/chat/completions/:request_id` | Bearer | Poll asynchronous inference jobs |
| `GET /challenge/:token` | Signed 1-time link | Remote browser modal for human Captcha/login verification with optional PIN |

### Useful Request Headers

- **`X-WMAdapter-Async: true`** — Returns `202 Accepted` immediately with `poll_url` (`/v1/jobs/:request_id`).
- **`Idempotency-Key` / `X-WMAdapter-Request-Key`** — Safe retry deduplication across unstable networks.
- **`X-WMAdapter-Task`** — Explicit category override (`coding`, `reasoning`, `research`, `fast`, `vision`, `image_gen`).
- **`X-WMAdapter-Client`** — Client identifier override (`opencode`, `dsh`, `hermes`, `pi`, `omp`) for context budget compaction.
- **`X-WMAdapter-Simulate-Challenge: true`** — Triggers a simulated Captcha hold to test `/challenge/:token` auto-resume.

### Supported Coding Clients

Pre-populated snippets with your live Gateway API key are generated automatically inside the **Clients & Snippets** tab. See **[docs/clients.md](docs/clients.md)** for full configs and SDK examples for:

- **OpenCode** (`~/.config/opencode/opencode.json`)
- **DeepSeek Harness (`dsh`)** (`~/.config/dsh/config.yaml`)
- **Hermes** (`~/.hermes/providers.yaml`)
- **Pi** (`~/.pi/agent/models.json`)
- **OMP** (`~/.omp/config.toml`)
- Standard **Python** & **Node.js/TypeScript** OpenAI SDKs

---

## Simulation Mode vs. Real Playwright Mode

On startup, `createAutoBrowserDriver()` checks if `playwright` and Chromium binaries are installed in the runtime environment:

The dashboard header shows gateway availability and active requests. Check `GET /health` for the configured browser driver, and check the provider sign-in dialog for the mode of that specific session. See [provider sign-in instructions](docs/providers.md#3-remote-interactive-browser-login).

- **`PlaywrightDriver` (`driverMode: "playwright"`):** Used in Docker Compose and servers with Chromium installed (`npx playwright install chromium`). Launches real isolated persistent Chromium contexts (`profiles/<providerId>`), streams live JPEG CDP frames over WebSocket for login/Captcha solving, attaches the Network Stream Tap, and runs real DOM fallback chains.
- **`SimulatedBrowserDriver` (`driverMode: "simulated"`):** Automatically selected when Chromium is absent (such as local UI development or cloud preview sandboxes). Provides interactive SVG WebSocket frames, simulated `storageState` capture, simulated Captcha Stream-Hold (`/challenge/:token`), and simulated `DOM_DRIFT` snapshots & selector verification so every Control Plane workflow can be tested end-to-end without Chromium.

> Official `tos: safe` API pools (`gemini_api`, `z_ai_api`, NIM, Groq, OpenRouter) always execute real HTTP `fetch()` calls in **both** modes whenever valid API keys are configured.

---

## Documentation

| Guide | Topics Covered |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Module map, dependency rules, request lifecycle, persistence, browser sessions |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Setup, commands, testing, conventions, debugging, releases |
| [docs/decisions/](docs/decisions/) | Architecture Decision Records (HTTP module split, SQLite store) |
| [AGENTS.md](AGENTS.md) | Machine-readable architecture map and boundaries for coding agents |
| [docs/vps-deployment.md](docs/vps-deployment.md) | VPS sizing (2–4 GB RAM), Docker Compose, Tailscale Serve, Caddy & Nginx SSE/WS configs, Proxies |
| [docs/providers.md](docs/providers.md) | `tos: safe` API pools, Custom OpenAI presets, DeepSeek/Qwen/Z.ai/AI Studio Web, Remote Login, Combos |
| [docs/clients.md](docs/clients.md) | Client snippets (OpenCode, dsh, Hermes, Pi, OMP), SDKs, Async jobs, Timeout settings |
| [docs/evolution-and-self-healing.md](docs/evolution-and-self-healing.md) | Fitness Constitution, Tier 1 vs Tier 2 proposals, Rollback snapshots, `DOM_DRIFT` & Selector Healer |
| [docs/security-and-tos.md](docs/security-and-tos.md) | AES-256-GCM encryption, `scrypt` & Cookie auth, SSRF guardrails, ToS isolation policies |
| [docs/api-and-cli.md](docs/api-and-cli.md) | Complete `/admin/*`, WebSocket, and `wmadapter-v2` CLI reference |
| [docs/configuration.md](docs/configuration.md) | Full environment variable (`WMADAPTER_*`) and `config.yaml` reference |
| [docs/TESTING.md](docs/TESTING.md) | Unit, audit, SQLite, and humanized-browser test suites |

---

## Persistent Store (SQLite)

Panel configuration, provider credentials and engine state live in
`data/wmadapter.db` (SQLite, WAL, `synchronous=FULL`). Secrets stay encrypted with
the same AES-256-GCM envelope; only ciphertext reaches the database.

- **One-time migration:** an existing `data/store.json` is imported on first boot,
  copied to `data/store.json.pre-sqlite.bak`, and moved aside as `store.json.migrated`.
  The database is then the only source of truth.
- **Rollback:** `WMADAPTER_STORE=json` keeps using `store.json` (now fsynced with an
  atomic rename). `WMADAPTER_STORE=sqlite` fails fast instead of falling back.
- **Runtime:** `node:sqlite` is built into Node 22.5+/24, so there is no native build
  step. On older runtimes the gateway automatically uses the JSON store.
- **Backups:** `GET /admin/backup` exports the JSON snapshot; restoring it writes back
  through the same transactional path.

```bash
sqlite3 data/wmadapter.db "select revision, updated_at from state;"   # inspect
sqlite3 data/wmadapter.db "select key, value from meta;"
```

---

## Test Environment

The test environment is isolated from the product on every axis:

| | Product | Test |
| --- | --- | --- |
| Port | `11555` (`config.yaml`) | `11556` (`config.test.yaml`) |
| State | `data/` | `.test-state/data/` |
| Browser profiles | configured per provider | `.test-state/profiles/` |
| Start | `npm run start:product` | `npm run start:test` |

`.test-state` survives restarts on purpose: a DeepSeek `userToken` saved during a
session is still there after the gateway restarts (it is not a `/tmp` scratch dir).

```bash
npm run build
npm run start:test          # http://127.0.0.1:11556, real Playwright when Chrome exists
```

The test state is created on first run; the dashboard asks for an admin password
once. To point a test run at another browser, export
`WMADAPTER_BROWSER_EXECUTABLE=/path/to/chrome` before `npm run start:test`.

---

## Humanized Browser Turns

Live console providers (DeepSeek Web first) inspect how a browser behaves, not only
which token it carries. WMAdapter drives them through `src/server/browserDriver.ts`
with the primitives in `src/server/browser/humanize.ts`:

| Signal a provider checks | What WMAdapter sends |
| --- | --- |
| `navigator.webdriver`, automation UA, zero plugins | Init script before app boot: `webdriver=false`, standard plugin list, consistent `userAgentData` brands, real `languages`/`hardwareConcurrency` |
| UA / Client Hints / viewport mismatch | One persisted fingerprint per profile: `Chrome/<major>` UA, matching `sec-ch-ua` brands, screen ≥ viewport, `Asia/Tehran` / `en-US` |
| Instant `fill()` then `click()` | Curved pointer trail → hover dwell → press/release delay; typed keystrokes (real `keydown` events), pauses between words, `Shift+Enter` for multi-line prompts |
| Submitting before the app is ready | Waits for the tab to settle (SPA redirects, sign-in page, Cloudflare / AWS WAF interstitials are reported, never misread as healthy) |
| Burst traffic | Concurrency=1 queue, randomized inter-turn jitter, consecutive-turn caps (all configurable per provider in **Routing & Combos**) |

Operational notes:

- `WMADAPTER_HUMANIZE_SPEED` scales every delay (`0` = instant, used by tests; default `1`).
- `WMADAPTER_PAGE_SETTLE_MS` overrides the 25 s page-settle budget.
- A provider edge block (HTTP 403 / AWS WAF `x-amzn-waf-action: challenge` / CloudFront)
  is a **network/IP-level** decision: no browser flag or typing pattern fixes it. Set a
  residential or rotating proxy for that provider (**Providers & Auth → Proxy**) and the
  saved `userToken` keeps working unchanged.
- A real login wall mid-turn freezes the provider as `NEEDS_AUTH` and surfaces the
  challenge/verification message instead of retrying a revoked session.

Verification without provider traffic:

```bash
npm run build
node scripts/diagnostics/mock-deepseek.mjs &               # local DeepSeek-like console on :18090
WMADAPTER_DATA_DIR=/tmp/wm-e2e/data \
WMADAPTER_PROFILES_DIR=/tmp/wm-e2e/profiles \
WMADAPTER_BROWSER_EXECUTABLE=/usr/bin/google-chrome \
WMADAPTER_HUMANIZE_SPEED=0.05 MOCK_STATE_DIR=/tmp/wm-e2e \
npx tsx scripts/diagnostics/e2e-humanized-turn.ts         # prints health, reply and page-observed probe
node --import tsx --test tests/humanized-browser.test.ts  # unit + real-browser checks
node --import tsx --test tests/audit-e2e.test.ts          # gateway end-to-end audit
```

---

## Security & Terms of Service Notice

- **Protect Public Deployments:** Never expose plain HTTP on a public VPS. Always terminate TLS via Tailscale Serve, Caddy, or Nginx, keep `X-Forwarded-For` enabled so reverse-proxied traffic never triggers `allowLocalhostBypass`, and enable a Challenge Verification PIN in **Logs & Settings** before sharing `/challenge/:token` links remotely. Review [SECURITY.md](SECURITY.md) before going live.
- **Respect Upstream Terms of Service:** WMAdapter explicitly tags every provider as either **`tos: safe`** (official/OpenAI developer APIs) or **`tos: experimental/web`** (automated browser sessions). Use `coding/safe-api`, disable `allowExperimentalWeb` on sensitive routes, and **never** automate primary personal accounts — especially for `ai_studio_web`, which is disabled by default and should only be used with a dedicated secondary account and clean HTTP/SOCKS5 proxy.

---

## Screenshots

<!-- Screenshots: Replace paths below with captured PNGs from your deployment (e.g. docs/assets/...) -->
<!--
| Overview & Provider Health | Routing & Category Policies |
| :---: | :---: |
| ![Overview](docs/assets/overview.png) | ![Routing & Combos](docs/assets/routing.png) |

| Remote Browser & Challenge Modal | Evolution Center & Self-Healing |
| :---: | :---: |
| ![Remote Challenge Modal](docs/assets/remote-challenge.png) | ![Evolution Center](docs/assets/evolution-center.png) |
-->

*Control Plane views across the 7 workspace tabs: **Overview**, **Providers & Auth**, **Routing & Combos**, **Live Queue & Jobs**, **Clients & Snippets**, **Evolution Center**, and **Logs & Settings**.*

---

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) for setup,
`npm run typecheck`, `npm test` and PR expectations. Participation is governed by
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md); significant changes are tracked in
[CHANGELOG.md](CHANGELOG.md) and explained in [docs/decisions/](docs/decisions/).

## License

MIT
