# Contributing to WMAdapter v2

Thank you for helping improve **WMAdapter v2**! Contributions across adapters, DOM selector chains, task classifier heuristics, and UI improvements are welcome.

---

## Development Setup

```bash
git clone https://github.com/arashashrafii/wmadapter-v2.git
cd wmadapter-v2
npm install
cp .env.example .env
npm run dev
```

The unified Express + Vite dev server starts on **`http://localhost:3000`** (`HOST=0.0.0.0`, `PORT=3000`).

> **Note:** When Chromium / Playwright binaries are not installed locally, `server.ts` automatically boots `SimulatedBrowserDriver` (`driverMode: "simulated"`), allowing you to develop and test Control Plane UI, routing policies, `/challenge/:token` stream-hold, and `DOM_DRIFT` self-healing immediately.

---

## Verification & Checks

Run typechecking, production build, and Playwright end-to-end tests before opening a pull request:

```bash
# TypeScript typechecks (server + React client)
npm run lint

# Production bundle build (dist/ + client assets)
npm run build

# Playwright end-to-end suite
npm test
```

If Python legacy tests are touched, run them using the test config (`config.test.yaml` on port `11556`) per `AGENTS.md`:

```bash
.venv/bin/pytest -q
```

---

## How to Add a New Provider or Feature

### 1. Adding an Official or OpenAI-Compatible API Adapter (`tos: safe`)
- **No-code path:** Most OpenAI-compatible APIs (NVIDIA NIM, Groq, OpenRouter, Together, local vLLM/Ollama) can be added directly in **Providers & Auth -> Add Custom OpenAI API** or as a preset in `src/components/ProvidersPage.tsx`.
- **Dedicated pool adapter:**
  1. Add default model constants and a service class (similar to `GeminiApiPoolService` / `ZAiApiPoolService`) in `src/server/providersV2.ts`.
  2. Add store persistence fields (encrypted keys + pool stats) in `src/server/store.ts` and register default models in `createDefaultDiscoveredModels()`.
  3. Wire health view, model discovery, and execution hops inside `SmartGatewayRouter` (`src/server/routerV2.ts`).
  4. Expose UI key-pool management controls in `src/components/ProvidersPage.tsx` and onboarding support in `src/components/OnboardingWizard.tsx` if needed.

### 2. Adding or Updating a Web Provider Selector Profile (`tos: experimental/web`)
Browser-backed providers rely on data-driven `SelectorProfile` fallback chains stored in `data/store.json` (initialized in `src/server/store.ts`) rather than hardcoded single selectors:
1. Update or add the provider entry in `createDefaultSelectorProfile(providerId)` inside `src/server/store.ts` with ordered ARIA-first fallback arrays for:
   - `promptInput`
   - `sendButton`
   - `modelPickerTrigger`
   - `modelOptionList`
   - `stopButton`
   - `responseContainer`
   - `challengeIndicator`
2. Add URL matchers and SSE/JSON payload extraction rules in `attachResponseInterceptor()` (`src/server/browser/selectorHealer.ts`) so the **Network Stream Tap** captures clean responses before DOM extraction fallback.
3. For specialized playground controls (like Google AI Studio toggles), add a dedicated adapter under `src/server/providers/` (see `src/server/providers/aiStudioWeb.ts` as the reference pattern) and wire it into `src/server/browserDriver.ts`.

### 3. Adding a Task Classifier Rule
The deterministic zero-latency (`<1 ms`) classifier lives in `src/server/routing/taskClassifier.ts`:
1. Add keyword, attachment, header, or client heuristics inside `classifyTask()`.
2. Keep priority ordering clear (`X-WMAdapter-Task` header override -> explicit `auto/<category>` alias -> `/v1/images` -> multimodal vision -> tool declarations -> coding cues -> deep reasoning -> research -> fast default).
3. Ensure the function remains strictly synchronous and free of network/LLM calls.

---

## Pull Request Guidelines
- Keep **ToS separation** intact: never route `experimental/web` browser sessions inside `safe`-only routes (`coding/safe-api`, `allowExperimentalWeb: false`).
- Keep **Evolution Center Tier 2 (`code_patch`)** strictly read-only — never auto-execute source code modifications.
- Redact any tokens, cookies, or API keys in logs (`src/security.ts`).
- Ensure `npm run lint` and `npm run build` pass cleanly.
