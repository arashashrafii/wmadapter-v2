# Providers, Models & Routing Pools

WMAdapter v2 strictly separates **official / OpenAI-compatible APIs** (`tos: safe`) from **Playwright browser-backed web interfaces** (`tos: experimental/web`).

---

## 1. Official & Custom API Pools (`tos: safe`)

All `tos: safe` providers execute via native server-side `fetch()` with zero browser overhead, circuit-breaker tracking, and automatic key rotation.

### Google Gemini Free API Pool (`gemini_api`)
- **Upstream Endpoint:** `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`
- **Built-in Models:**
  - `gemini-4-hydrogen` (`coding`, `reasoning`, `research`, `vision`)
  - `gemini-3.8-flash` (`coding`, `fast`, `research`, `vision`)
  - `gemini-3.6-flash` (`fast`, `research`)
  - `gemini-3.5-flash-lite` (`fast`)
- **Multi-Key Rotation:** Add multiple Google AI Studio API keys (labeled by project) in **Onboarding** or **Providers & Auth**. WMAdapter tracks per-key `rpmUsed`/`rpmLimit` and `rpdUsed`/`rpdLimit`, rotating across healthy keys and placing rate-limited (`429`) keys on cooldown automatically.
- **Discovery:** Clicking **Sync Models** queries Google's `/v1beta/models` endpoint to discover newly released models and infer capabilities.

### Z.ai Official Free API Pool (`z_ai_api`)
- **Upstream Endpoint:** `https://api.z.ai/api/paas/v4/chat/completions`
- **Built-in Models:**
  - `glm-4.7-flash` (`fast`, `coding`)
  - `glm-4.5-flash` (`fast`)
  - `glm-4.6v-flash` (`vision`, `fast`)
- **Defaults:** Tracks per-key quota (`20 RPM`, `2000 RPD` default) and rotates automatically on `429`.

### Custom OpenAI-Compatible APIs (`custom_openai_api`)
Add any OpenAI-compatible provider directly from **Providers & Auth -> Add Custom OpenAI API** with one-click templates for popular free/low-cost providers:

| Preset | Base URL | Example Free / Popular Models |
| --- | --- | --- |
| **NVIDIA NIM** | `https://integrate.api.nvidia.com/v1` | `z-ai/glm-5.3-flash`, `deepseek-ai/deepseek-v3.2`, `qwen/qwen3-coder-480b-a35b-instruct` |
| **Groq** | `https://api.groq.com/openai/v1` | `llama-3.3-70b-versatile`, `llama-3.1-8b-instant`, `deepseek-r1-distill-llama-70b` |
| **OpenRouter** | `https://openrouter.ai/api/v1` | `google/gemini-2.0-flash-exp:free`, `deepseek/deepseek-r1:free`, `qwen/qwen-2.5-coder-32b-instruct:free` |
| **Custom** | Any `https://...` or private/local URL | Auto-discovered via `GET /models` |

> **SSRF Protection:** Custom endpoints reject cloud metadata targets (`169.254.169.254`, `metadata.google.internal`) via `isValidOutboundEndpoint`.

---

## 2. Browser-Backed Web Providers (`tos: experimental/web`)

Browser providers run inside isolated persistent Playwright Chromium profiles (`profiles/<providerId>`) with encrypted `storageState` backup, concurrency=1 humanized turn queues, randomized inter-turn jitter, and the **Self-Healing DOM Selector Engine**.

| Provider ID | Login URL | Default Models | Capabilities / Special Features |
| --- | --- | --- | --- |
| `deepseek_web` | `https://chat.deepseek.com/` | `deepseek-chat`, `deepseek-reasoner` | Coding, reasoning, DeepThink / web chat |
| `qwen_web` | `https://chat.qwen.ai/` | `qwen-chat`, `qwen3.7-plus`, `qwen3.8-max`, `qwen3.8-omni-flash`, `qwen-image-3.0` | Multimodal vision + native image generation (`/v1/images`) |
| `z_ai_web` | `https://chat.z.ai/` | `glm-5.3`, `glm-5.3-flash`, `glm-5.2` | Coding, reasoning, fast chat |
| `ai_studio_web` | `https://aistudio.google.com/` | `gemini-4-hydrogen-web`, `gemini-3.8-pro-web`, `gemini-3.8-flash-web`, `gemini-4-pro-preview-web` | **Google AI Studio Playground Controls** (disabled by default until configured) |

### Google AI Studio Web (`ai_studio_web`) Capabilities
Implemented in `src/server/providers/aiStudioWeb.ts`, `ai_studio_web` unlocks AI Studio Playground features that are unavailable or limited on standard OpenAI-compat API keys:
- **Grounding with Google Search** (`enableGoogleSearchGrounding`, enabled by default) — prioritized automatically for `research` tasks when `preferGroundedSearch` is active.
- **URL Context** (`enableUrlContext`)
- **Code Execution** (`enableCodeExecution`)
- **Thinking Level** (`thinkingLevel`: `low` | `medium` | `high`)
- **Hardened Chromium Launch Flags** (`--disable-blink-features=AutomationControlled`, `--disable-features=IsolateOrigins,site-per-process`, `--lang=en-US,en`).
- **Network Stream Tap:** Captures `generateContent` / `streamGenerateContent` / `alkalimakersuite` / `batchexecute` responses before falling back to Angular Material (`ms-chat-turn`, `ms-text-chunk`) DOM extraction.

---

## 3. Remote Interactive Browser Login

You do **not** need VNC, X11 forwarding, or SSH tunnels to authenticate web providers on a headless VPS:
1. Open **Providers & Auth** and click **Remote Browser Login** on any web provider.
2. The Control Plane opens `RemoteBrowserModal` streaming live viewport frames over WebSocket (`/ws/browser-auth/:providerId`).
3. Click, scroll, type, and complete login / 2FA / Captcha directly inside your browser.
4. Click **Save & Verify Auth** — WMAdapter encrypts and stores Playwright `storageState` in `data/store.json`, resets the provider state to `HEALTHY`, and runs model discovery.

---

## 4. Web Tool-Calling Bridge

Browser chat UIs do not natively accept OpenAI's `tools` JSON array. When a coding agent (like OpenCode or OpenClaw) sends tool definitions to a web provider, `injectWebToolBridge()` (`src/server/providersV2.ts`):
1. Serializes the tool schemas into a compact instruction block (plus any `settings.webToolBridgePromptSuffix` tuned by Evolution Center).
2. Instructs the web model to emit deterministic `<tool_call>{"name": "...", "arguments": {...}}</tool_call>` blocks.
3. Parses the response with `extractToolCallsFromText()` and returns standard OpenAI `choices[0].delta.tool_calls` or `message.tool_calls`.

---

## 5. Routing Combos & Category Buckets

Manage routing in **Routing & Combos**:

### Default Virtual Routes & Combos
- `auto/smart` — Automatically classifies each request into one of the 6 categories below and applies that category's policy.
- `auto/coding`, `auto/reasoning`, `auto/research`, `auto/fast`, `auto/vision`, `auto/image_gen` — Routes directly to a specific category bucket.
- `auto/coding-free` *(Combo, `priority_fallback`, `allowExperimentalWeb: true`)*: `gemini-4-hydrogen` -> `deepseek-chat` -> `qwen3.8-max`.
- `coding/safe-api` *(Combo, `quota_aware`, `allowExperimentalWeb: false`)*: `gemini-4-hydrogen` -> `gemini-3.8-flash` (strictly `tos: safe`).
- `coding/balanced` *(Combo, `priority_fallback`, `allowExperimentalWeb: true`)*: `gemini-4-hydrogen` -> `glm-4.7-flash` -> `deepseek-chat`.
- `reasoning/deep` *(Combo, `priority_fallback`, `allowExperimentalWeb: true`)*: `gemini-4-hydrogen` -> `deepseek-reasoner` -> `qwen3.8-max`.

### Category Distribution Policies
| Policy | Behavior |
| --- | --- |
| `sticky-spillover` | Pins a `conversation_id` to its active healthy model until `maxConsecutiveTurns` or error, then spills over to the least-loaded healthy candidate. |
| `api-first-then-web` | Strictly tries all healthy `tos: safe` API pool models first; only touches `tos: experimental/web` if all safe APIs are rate-limited, broken, or missing keys. |
| `least-loaded` | Scores candidates by active requests, queue depth, hourly volume, and moving-average latency. |
| `round-robin` | Cycles evenly across all enabled & healthy candidates in the bucket. |
