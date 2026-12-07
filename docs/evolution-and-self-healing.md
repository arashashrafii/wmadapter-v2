# Evolution Center & Self-Healing DOM Selector Engine

WMAdapter v2 combines **goal-driven operational reflection** with **AI-assisted DOM selector recovery** while keeping the operator firmly in control via mandatory approval and 1-click rollback.

---

## 1. Self-Healing DOM Selector Engine (`src/server/browser/selectorHealer.ts`)

Upstream web AI interfaces (`deepseek_web`, `qwen_web`, `z_ai_web`, `ai_studio_web`) periodically redesign buttons, CSS classes, or Angular/React wrappers. WMAdapter handles this with three cooperating layers:

### A. Data-Driven Fallback Selector Chains (`SelectorProfile`)
Instead of hardcoded single selectors, every web provider persists an editable `SelectorProfile` in `data/wmadapter.db` (or `data/store.json` with `WMADAPTER_STORE=json`; inspectable and editable in **Providers & Auth**) with ordered ARIA-first fallback chains across **7 UI slots**:
1. `promptInput`
2. `sendButton`
3. `modelPickerTrigger`
4. `modelOptionList`
5. `stopButton`
6. `responseContainer`
7. `challengeIndicator`

### B. Network Stream Tap (`attachResponseInterceptor`)
Inside `PlaywrightDriver`, WMAdapter attaches a response interceptor to the browser page before submitting a prompt. It captures completion SSE/JSON payloads directly from upstream network responses (`/chat/completion`, `/api/v2/chat`, `generateContent`, `streamGenerateContent`, `alkalimakersuite`, `batchexecute`), using DOM text extraction (`responseContainer`) only as a fallback. That means cosmetic changes to assistant message containers rarely break output capture.

### C. `DOM_DRIFT` Classification vs. `CHALLENGE_PAUSED`
When `resolveFallbackChain()` exhausts a primary UI anchor (`promptInput`, `sendButton`, `modelPickerTrigger`) without finding a visible element:
1. It checks every selector in `challengeIndicator` (`challenges.cloudflare.com`, `cf-turnstile`, `captcha`, `accounts.google.com`, `input[type="password"]`).
2. If a challenge is visible -> freezes as **`CHALLENGE_PAUSED`** / **`NEEDS_AUTH`** (`ChallengeFrozenError`).
3. If **no** challenge indicator is present -> classifies specifically as **`DOM_DRIFT`** (`DomDriftError`, distinct from Captcha and HTTP 429).

### D. AI-Powered Discovery & Live Verification (`healProviderSelectors`)
1. **Sanitized Interactive Snapshot:** Extracts at most 42 visible/interactive nodes (`textarea`, `input:not([type="password"]):not([type="hidden"])`, `[contenteditable="true"]`, `button`, `[role="textbox"]`, `[role="combobox"]`, `[role="listbox"]`, `[role="option"]`) capped at **<= 3,900 bytes** (~4 KB). Cookies, `localStorage`, hidden tokens, and password/prompt contents are never read.
2. **Official API Healing Model:** Sends the compact snapshot to a healthy official API model (`settings.selectorHealModel`, defaulting to `gemini-4-hydrogen`) so browser healing never depends on a broken browser. Falls back cleanly to `deterministic-dom-analyzer` if no API key is configured.
3. **Live Verification Gate:** Every proposed selector chain is tested against the active page (or snapshot in `simulated` mode) requiring `matchedCount === 1`, `visible === true`, and `enabled === true` before acceptance.

### E. Creator Control Modes (Configurable in Logs & Settings / Evolution Center)
- **`require_approval` (Default):** Logs the `DOM_DRIFT` event, increments `driftCount`, and queues a Tier-1 `selector_patch` proposal in **Evolution Center** with slot-by-slot verification badges (`PASS`/`FAIL`) waiting for **Approve & Apply**.
- **`auto_apply_verified`:** Only when **all** verified slots pass (`allVerified === true`), saves a rollback snapshot automatically, applies the new `SelectorProfile`, increments its version, and resumes the provider to `HEALTHY`.

---

## 2. Goal-Driven Evolution Center (`src/server/evolution/`)

The Evolution Center continuously computes a live **Gateway Fitness Score (0–100)** from the rolling 500-event telemetry buffer (`TelemetryCollector`):

### Fitness Constitution (Default Weights & Targets)
Editable in **Evolution Center -> Constitution**:

| Dimension | Default Weight | Target | Telemetry Signal |
| --- | --- | --- | --- |
| **Anti-Bot Safety** | `35` | `maxChallengeRatePct <= 5%` | `challenge_triggered` + `rate_limit_429` rates |
| **Tool-Call Accuracy** | `30` | `minToolSuccessPct >= 95%` | `malformed_tool_call` vs total turns |
| **Latency Speed** | `20` | `targetMedianLatencyMs <= 1500 ms` | Median end-to-end turn latency |
| **ToS Compliance** | `15` | Maximize `tos: safe` share | % of traffic served by `safe` API pools |

### Reflection Analysis & Evolution Tiers (`EvolutionProposalEngine`)
Run **Run Self-Reflection** manually or enable periodic analysis (`evolutionScheduleEnabled`, `evolutionIntervalMinutes`) using `settings.evolutionModel` (default `gemini-4-hydrogen`, falling back to `deterministic-heuristic-analyzer`):

- **Tier 1 — Executable Configuration Proposals (Require Creator Approval, Max 50 stored):**
  - `config_tuning` (`antibot` jitter & consecutive-turn caps, `category_policy` switching e.g. `api-first-then-web`, `context_budget` expansion for supported clients, `challenge_policy`)
  - `prompt_tuning` (`webToolBridgePromptSuffix` hardening for RFC-8259 `<tool_call>` JSON reliability)
  - `selector_patch` (verified `SelectorProfile` updates from Self-Healing)
- **Tier 2 — Read-Only Code Patch Suggestions (`code_patch`):**
  - Strictly read-only unified diffs (`Export Diff`) for code-level improvements (such as tolerant JSON fence stripping).
  - **Never** auto-applied or executed at runtime — `approveProposal()` explicitly rejects `tier === "code_patch"`.

### Automatic Pre-Apply Snapshots & 1-Click Rollback
Every time a Tier-1 proposal is approved (or a verified selector patch auto-applies), WMAdapter saves an `EvolutionConfigSnapshot` (capturing `settings`, `categories`, `webAntiBot`, and `webSelectorProfiles`, keeping the latest **20** snapshots) in `data/wmadapter.db`. Clicking **Rollback** in **Evolution Center** immediately restores the prior configuration state.
