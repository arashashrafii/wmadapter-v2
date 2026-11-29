# WMAdapter v2 Architecture

WMAdapter v2 is a single-process, self-hosted TypeScript gateway and Control Plane (`server.ts`) that unifies **official free-tier API pools** (`tos: safe`) and **authenticated Playwright browser sessions** (`tos: experimental/web`) behind an OpenAI-compatible `/v1/*` surface.

---

## High-Level System Overview

```mermaid
flowchart LR
  subgraph Clients["Coding & Agent Clients"]
    C1["OpenCode / OpenClaw / dsh"]
    C2["Hermes / Pi / OMP / SDKs"]
  end

  subgraph Gateway["Express + WebSocket Server (:3000)"]
    AUTH["Bearer Auth & Idempotency Store"]
    BUDGET["Client Detection & Context Trimmer"]
    CLASS["Task Classifier (<1ms deterministic)"]
    DIST["Category Load Distributor & Combos"]
    RES["3-Layer Resilience & Humanized Queue"]
    HOLD["Challenge Link Manager & SSE Stream-Hold"]
    HEAL["Self-Healing Selector Engine + Network Tap"]
    EVO["Telemetry & Evolution Engine"]
    UI["React Control Plane SPA & WS Screencast"]
  end

  subgraph Providers["Provider Pools & Drivers"]
    SAFE["tos: safe APIs\nGemini Free · Z.ai Free · NIM · Groq · OpenRouter"]
    WEB["tos: experimental/web\nPlaywrightDriver / SimulatedBrowserDriver\nDeepSeek · Qwen · Z.ai · AI Studio Web"]
  end

  C1 & C2 -->|"/v1/chat/completions · /v1/responses · /v1/images"| AUTH
  AUTH --> BUDGET --> CLASS --> DIST --> RES
  RES -->|"API HTTP fetch"| SAFE
  RES -->|"Concurrency=1 + Jitter"| WEB
  WEB <-->|"SSE Tap & Fallback Chains"| HEAL
  WEB -->|"Captcha / Login Wall"| HOLD
  HOLD <-->|"/challenge/:token & /ws/challenge-auth/:token"| UI
  AUTH & RES & HEAL --> EVO
  UI <-->|"/admin/* & /ws/browser-auth/*"| Gateway
```

---

## Core Subsystems

### 1. Unified HTTP, SSE & WebSocket Server (`server.ts`)
- Binds both the **React Control Plane SPA** and the **OpenAI-compatible `/v1/*` API** on a single Node.js HTTP server (`PORT=3000`, `HOST=0.0.0.0` by default).
- In development (`NODE_ENV !== "production"`), mounts `vite.middlewares` directly inside Express. In production (`npm run build && npm start`), serves prebuilt static assets from `dist/public/` via `dist/server.js`.
- Upgrades WebSocket connections for:
  - `/ws/browser-auth/:providerId` — Admin-authenticated interactive remote browser login & `storageState` capture.
  - `/ws/challenge-auth/:token` — One-time HMAC-signed remote Captcha/challenge solver.

### 2. Zero-Latency Task Classifier (`src/server/routing/taskClassifier.ts`)
Runs synchronously in **< 1 ms** with **zero LLM calls** on incoming requests to classify workload intent into one of six categories (`coding`, `reasoning`, `research`, `fast`, `vision`, `image_gen`):
1. `X-WMAdapter-Task` header override (`coding`, `reasoning`, `research`, `fast`, `vision`, `image_gen`)
2. Explicit virtual alias (`auto/coding`, `auto/reasoning`, `auto/research`, `auto/fast`, `auto/vision`, `auto/image_gen`)
3. Image endpoints (`/v1/images`, `/v1/images/generations`) -> `image_gen`
4. Multimodal attachments (`image_url`, `input_image`, `image`) -> `vision`
5. OpenAI `tools` declarations -> `coding`
6. Coding agent client headers (`OpenCode`, `OpenClaw`, `DSH`, `Hermes`, `Pi`, `OMP`), code fences, file paths, stack traces, or coding keywords -> `coding`
7. Long context (`>= 6000` chars) or architecture/proof/math cues -> `reasoning`
8. Summarization, comparison, or documentation synthesis cues -> `research`
9. Default short-form queries -> `fast`

### 3. Smart Category Load Distributor & Combos (`src/server/routing/loadDistributor.ts`, `src/server/routerV2.ts`)
- Each of the 6 `TaskCategory` buckets maintains an ordered list of enabled `providerId::modelId` candidates (populated by `ModelDiscoveryService` and editable in **Routing & Combos**) plus one of four distribution policies:
  - `sticky-spillover` (default for `coding`): pins a conversation to the current healthy model until `maxConsecutiveTurns` or failure, then spills over cleanly.
  - `api-first-then-web` (default for `reasoning`, `vision`): exhausts all healthy `tos: safe` API pool candidates before touching `tos: experimental/web` browser sessions.
  - `least-loaded` (default for `research`, `fast`, `image_gen`): scores models dynamically by `requestsLastHour * 10 + activeRequests * 25 + queueDepth * 15 + avgLatencyMs / 1000`. (For `research` when `preferGroundedSearch` is enabled, `ai_studio_web` is prioritized.)
  - `round-robin`: rotates evenly across healthy models in the bucket.
- Explicit **Routing Combos** (e.g., `auto/coding-free`, `coding/safe-api`) support `priority_fallback` or `quota_aware` execution and an explicit `allowExperimentalWeb` guardrail flag.

### 4. Client Context Budgeting & Web Tool-Calling Bridge (`src/server/providersV2.ts`)
- Identifies calling agents via `X-WMAdapter-Client` and `User-Agent` (`OpenCode`, `OpenClaw`, `DSH`, `Hermes`, `Pi`, `OMP`, or generic OpenAI clients).
- Applies character-based compaction (`applyClientContextBudget`) preserving system prompts and recent turns so long IDE loops do not overflow free API or web chat contexts.
- For browser-backed models that lack native OpenAI `tools` parameters, `injectWebToolBridge` converts OpenAI tool schemas into structured `<tool_call>{"name": ..., "arguments": ...}</tool_call>` instructions and parses emitted calls back into OpenAI `tool_calls` deltas.

### 5. 3-Layer Resilience & Humanized Queue (`src/server/resilience.ts`)
Every provider maintains an independent resilience state machine (`HEALTHY`, `COOLDOWN`, `CIRCUIT_OPEN`, `NEEDS_AUTH`, `CHALLENGE_PAUSED`, `DOM_DRIFT`, `DISABLED`):
- **Layer 1 — Circuit Breaker:** Trips to `OPEN` after `failureThreshold` failures (default `3`), recovering via `HALF_OPEN` single-probe after `breakerResetSeconds` (default `60s`).
- **Layer 2 — Exponential 429 & Turn-Streak Cooldowns:** Applies `15s * 2^(streak-1)` capped at `300s` on rate limits, plus per-model lockouts and anti-bot turn-streak cooldowns after `maxConsecutiveTurns`.
- **Layer 3 — Challenge Freeze & `DOM_DRIFT` Separation:**
  - Captcha / Cloudflare / login walls freeze the provider queue (`CHALLENGE_PAUSED` or `NEEDS_AUTH`) without burning retry attempts.
  - Missing UI anchors without any active challenge marker trigger `DOM_DRIFT` (`DomDriftError`) and route into the **Self-Healing Selector Engine** (`src/server/browser/selectorHealer.ts`).
- Browser providers execute inside a serialized **concurrency=1 humanized queue** (`enqueueWebTurn`) with randomized inter-turn jitter (`minJitterMs`..`maxJitterMs`).

### 6. Human-in-the-Loop SSE Stream-Hold (`src/server/resilience/challengeLinks.ts`)
- When a browser provider hits a Captcha/login wall and `challengePolicy` triggers a hold (either `hold_and_link` or `spillover_first` after safe fallbacks exhaust), `ChallengeLinkManager` mints a signed, single-use `/challenge/:token` URL.
- For streaming requests (`stream: true`), the server emits an assistant notice (in `reasoning_content` and optionally `content`), keeps the HTTP connection alive with JSON chunk heartbeats every `streamHeartbeatSeconds` (default `5s`) and `: heartbeat` SSE comments every `10s`, and blocks cleanly on `waitForResolution()`.
- Once the operator completes verification in the remote browser modal (`wsChallengeAuth`), the provider resumes to `HEALTHY` and the held request continues seamlessly on the same HTTP stream.

### 7. Atomic Store & Encryption (`src/server/store.ts`, `src/server/crypto.ts`)
- Runtime configuration, encrypted API keys, encrypted proxy credentials, encrypted Playwright `storageState`, routing combos, telemetry (last 500 events), Evolution proposals (last 50), and rollback snapshots (last 20) persist atomically (write-temp-then-rename) to `data/store.json`.
- All secrets are encrypted at rest using **AES-256-GCM** keyed from `WMADAPTER_MASTER_KEY` or an auto-generated `data/.master.key` (`0600`).
