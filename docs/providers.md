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
- **Multi-Key Rotation:** Add multiple Google AI Studio API keys (labeled by project) in **Providers & Auth**. WMAdapter tracks per-key `rpmUsed`/`rpmLimit` and `rpdUsed`/`rpdLimit`, rotating across healthy keys and placing rate-limited (`429`) keys on cooldown automatically.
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
| `qwen_web` | `https://chat.qwen.ai/` | `qwen-chat`, `qwen3.7-plus`, `qwen3.8-max`, `qwen3.8-omni-flash` | Vision-labelled chat models; live image generation is not implemented |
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

1. Under **Providers & Auth**, press **Login** on any web provider card
   (`deepseek_web`, `qwen_web`, `ai_studio_web`, `z_ai_web`). In simulation mode
   the credential form opens instead.
2. When the dialog shows **Live provider page**, click inside the preview to sign in and complete any verification the provider requests. You can send text to a focused field using the controls above the preview.
3. Once the provider chat opens, select **Save session**. WMAdapter encrypts the browser session state, resumes the provider, and attempts model discovery. Send a chat request to verify the session works.

If you change a provider’s proxy, save it and reopen the sign-in dialog. The browser uses that provider’s saved settings when it starts. In live mode the footer shows **Provider proxy** or **Direct connection** and reports errors from the initial page load.

The interactive browser is headed by default (on `DISPLAY`, or a private Xvfb
started by the gateway; see `WMADAPTER_BROWSER_HEADLESS`). DeepSeek, Qwen,
AI Studio and Z.ai all use the same viewport, Save-session and storage-state
plumbing. Saved cookies are restored for every provider; saved origin
`localStorage` is restored once for DeepSeek (canonical `userToken` envelope),
AI Studio and Z.ai, so a saved session survives a container restart even when
the profile is recreated. Qwen keeps its shared CDP-attached Chromium profile
as the source of truth.

The preview shows the gateway’s Chromium browser over a WebSocket. **Connected** describes that connection. A **Demo browser** appears in simulation mode and cannot authenticate with the provider.

In Playwright mode, reopen the preview if the browser context closes while
loading. If the page times out and the preview stays open, use **Go** to retry.


### DeepSeek token format (important)

DeepSeek keeps `localStorage.userToken` as **JSON with a string version**:

```json
{"value":"<64-char token>","__version":"0"}
```

The browser app rewrites the entry to `{"value":null,"__version":"0"}` and redirects
to `/sign_in` when it finds a bare token or a numeric `__version: 0`. WMAdapter
normalizes both the bare token and the DevTools JSON form into the envelope above on
save (and again when restoring the session), so pasting either works.

Saving from the dashboard:

1. **Login** on the DeepSeek Web card.
2. Paste the `userToken` value and press **Validate & save token** (validates against
   DeepSeek's account service and persists it in one step).
3. **Test chat** runs one live, humanized turn.

### Login and test a web provider

Open **Providers & Auth → Login** on the web provider's card.

- **DeepSeek Web** reads the complete `userToken` value from Local Storage at `https://chat.deepseek.com`. WMAdapter restores it on that origin.
- **Qwen Web** accepts the `Cookie` header from an authenticated request to `chat.qwen.ai`. A successful import needs a live chat test.
- **Google AI Studio Web** and **Z.ai Web** use a dedicated Chrome profile. Sign in on the provider's site in that profile and close Chrome before testing the profile.

**Validate token** verifies DeepSeek credentials with its account service. With an empty DeepSeek field, **Validate saved token** verifies the previously saved token. For
Qwen it sends a short live chat from a temporary Chrome profile. Both checks
leave the saved session unchanged. **Save session** stores the supplied
credential encrypted. **Save and test chat** saves the validated DeepSeek value in the form before testing it. **Test chat** sends a short prompt using the saved session and verifies a live response from the provider’s default chat mode. When a credential is saved, the test keeps its Chrome tab open between runs. The login form shows that a session is saved without displaying its credential.

### Qwen remote sign-in

**Login** starts a Chromium process with the Qwen profile and shows it in the
panel. Playwright attaches over CDP. Sign in, then select **Save session**.
Closing the panel only disconnects: the browser stays running and chat requests
use it. It stops when the gateway stops. It runs headed; without `DISPLAY` the
gateway starts Xvfb, which must be installed (`apt install xvfb`).

The CDP port is chosen at random and listens on `127.0.0.1` only. Any local user
on the server can reach it, so do not share the host with untrusted users. A
proxy with a username falls back to a Playwright-owned browser.

### Manual verification recovery (shared contract, issue #24)

Every browser-backed provider (`deepseek_web`, `qwen_web`, `ai_studio_web`,
`z_ai_web`) uses one hold-and-resume flow when the provider page demands a
human step. It applies to chat streams and to admin diagnostics (provider
**Test chat** and the **Doctor** probe); cookie validation keeps its own
attempt lifecycle on the same one-time links (issue #23).

**Where each piece lives**

| Piece | Location |
| --- | --- |
| Challenge classification | The browser driver (`src/server/browserDriver.ts`): `assertProviderReady`/`checkHealth` probes and the `infer` catch set `challengeType` (`cloudflare` \| `captcha` \| `login_wall` \| `abuse_banner`) on the thrown error and mirror it to `PlaywrightDriver.failedChallenge`. `classifyChallengeFailure` (`src/server/resilience/manualVerification.ts`) only extracts that classification — it never inspects pages. Conversation-tab ownership (#22) is untouched. |
| One-time link | `ChallengeLinkManager.createChallengeSession` (`src/server/resilience/challengeLinks.ts`) mints a signed token (`signChallengeToken`: provider + job + `jti`, TTL ≥ 600s) and the clickable URL `<publicBaseUrl>/challenge/<token>`. The `jti` doubles as the attempt id. |
| Consumption | The user solves in the remote browser on the challenge page (`/ws/challenge-auth/<token>`, finish saves the session for chat/test purposes) or, in simulation mode, via `POST /api/challenge/<token>/verify` (PIN-gated when configured). Either path burns the token exactly once (`resolveToken`) and wakes the holder. A second use returns `410`. |
| Hold & resume | The operation awaits `waitForResolution(jti, holdTimeout)` and, on `resolved`, re-runs **once** after `claimManualVerificationResume(jti)` succeeds (later claims return `false`). Chat streams do this in `routerV2.ts`; admin diagnostics do it in a server-side continuation started by `startManualVerificationAttempt` (`src/server/app/routes/providers.ts`), which records the outcome via `completeManualVerification`. |
| States | User-facing: `waiting` → `resolved` \| `expired` \| `cancelled` (`ManualVerificationState`). Internal `pending` maps to `waiting`. Expiry/cancel burn the token, wake the holder with `timeout`/`cancelled`, and release any provider test slot. |

**API surface**

- Chat stream: SSE `challenge_link` event (gateway clients get the same
  notice as a `reasoning_content` chunk) carrying `challengeUrl`, `attemptId`,
  `state: "waiting"`, `challengeType`; on hold expiry/cancel the playground
  error event adds `challengeState: "expired" | "cancelled"`.
- `POST /admin/providers/:id/test-chat` → `202 { pending, state: "waiting",
  attemptId, challengeUrl, challengeType, expiresAtMs, verificationNote }`
  when challenged; the original test turn re-runs once after verification.
- Doctor (`run_doctor`) on challenge → `pending: true` plus a `verification`
  block with the same fields; the probe re-runs once after verification.
- `GET /admin/manual-verification/:attemptId` → status incl. `result`/`error`
  after a resumed diagnostic; `DELETE` cancels a waiting attempt. (Cookie
  validation attempts stay on `/admin/cookie-validation/:attemptId`.)

**Opting a new provider in**

1. Driver level: when a turn/probe hits a human step, throw an error with
   `challengeType` set (or let the driver mirror `failedChallenge`). Do not
   add page-scraping classification elsewhere.
2. Call `createChallengeSession({ providerId, providerName, jobId,
   challengeType, driverMode, originBaseUrl, ttlSeconds, purpose })` with
   purpose `chat_stream` or `provider_test_chat` (`cookie_validation` only
   for the #23 candidate-session flow).
3. Emit the hold info (`state: "waiting"`, `challengeUrl`, `attemptId`) to the
   client that started the operation and await `waitForResolution`.
4. On `resolved`, gate the single re-run with `claimManualVerificationResume`;
   on `timeout`/`cancelled`, fail the operation without retrying.
5. Diagnostics that must finish in the background record their outcome with
   `completeManualVerification` so `GET /admin/manual-verification/:attemptId`
   can report it; cover the flow with a mock-driver test like
   `tests/manual-verification.test.ts`.

**Dashboard needs (#25)**

The dashboard only needs, from the payloads above: the clickable
`challengeUrl` (open it in the host default browser), `attemptId` for
status/cancel calls, `state`, `challengeType`, `providerName`, and
`expiresInSeconds`/`expiresAtMs`. The raw token is embedded in the URL and
never needed separately.

### Manual Chrome sign-in in the local test environment

Start Chrome with `bash scripts/test-provider-login.sh deepseek` or
`bash scripts/test-provider-login.sh qwen`. Sign in on the provider's page,
then close the entire dedicated Chrome window so the gateway can open its profile.
Run the test gateway with `config.test.yaml`, port `11556`, and
`WMADAPTER_PROFILES_DIR=/tmp/opencode/wmadapter-test/profiles`.
To run the local test gateway with visible Chrome, set
`WMADAPTER_BROWSER_EXECUTABLE=/usr/bin/google-chrome` and
`WMADAPTER_BROWSER_HEADLESS=false` in its process environment.
Verify the session by sending a chat completion to the selected provider.


---

### Humanized drives (`deepseek_web`)

`deepseek_web` is driven with human-grade interaction instead of DOM shortcuts:

1. **Fingerprint**: one persisted Chrome identity per profile (UA, Client Hints,
   viewport, locale, timezone) in `profiles/deepseek_web/.wmadapter-fingerprint.json`.
2. **Stealth**: an init script runs before DeepSeek JS (`navigator.webdriver=false`,
   plugins, `userAgentData` brands, languages) - Playwright's `--enable-automation`
   flag is not passed.
3. **Settle**: the tab must reach a real interface (composer, password field, or a
   WAF/CloudFront interstitial) before a turn starts. DeepSeek answers new IPs with an
   AWS WAF `202 + x-amzn-waf-action: challenge` shell or a CloudFront `403`; both are
   reported as `challengeType: cloudflare` and need a residential/rotating proxy.
4. **Type**: curved pointer path → click composer → key-by-key typing (`Shift+Enter`
   for newlines, paused between words), then the composer content is verified.
5. **Submit**: a short human pause, then `Enter`; the send button is only clicked when
   Enter did not start the turn.
6. **Read**: a new `.ds-markdown` block, or an in-place rewrite of the last one, is
   accepted once the text is stable and the stop control disappeared.

### API provider proxies and key validation

API-key providers can use their own egress proxy (different providers often need
different exit regions):

1. Open **Providers & Auth → Gemini/Z.ai → Keys** (or **Proxy** on a custom API card).
2. Enable **Egress proxy**, enter `http://user:pass@host:port` (HTTP/HTTPS CONNECT)
   and save. The password is encrypted with the same AES-256-GCM envelope.
3. Every request for that provider now uses the proxy: key validation, model
   discovery and `/v1` chat calls.

**Validate keys** (`POST /admin/api-keys/validate`):

- With a pasted key (before saving) or `keyId`/`customApiId` for a stored key.
- The probe is `GET {baseUrl}/models` with `Authorization: Bearer <key>` through
  the provider proxy, so a 200 proves both the credential and the egress path.
- The response includes `status`, `latencyMs`, `proxy`, `reason`
  (`unauthorized` / `forbidden` / `rate_limited` / `proxy_error` / `network_error`
  / `timeout`) and a human message. Keys are never echoed back.

API providers accept HTTP/HTTPS proxies; browser providers additionally accept
SOCKS5 through Playwright.

## 4. Web Tool-Calling Bridge

Browser chat UIs do not natively accept OpenAI's `tools` JSON array. When a coding agent (such as OpenCode) sends tool definitions to a web provider, `injectWebToolBridge()` (`src/server/providersV2.ts`):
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

### Free API priority in automatic routes
For `auto/*` requests, healthy official free API models come first: the models on the
built-in free lists of the Gemini and Z.ai pools. A free model only gets this priority
inside a category whose candidate list includes it — by default those lists are seeded
from model capabilities (for example a fast-only free model is not a `reasoning`
candidate), and manual category edits remain authoritative. The category policy then
orders that group and the remaining models separately. Custom APIs and other pool
models get no priority, because WMAdapter cannot tell whether they are free. For
`research` with grounded search preferred, `ai_studio_web` still comes first.

A pool model is left out of an automatic route when its provider is unhealthy (open
circuit breaker or model lockout) or when no key can serve it: none assigned, all
cooling down or disabled, or all out of their `rpmLimit` / `rpdLimit`. The next
candidate is then used, and a dispatch that fails upstream likewise falls through to
the next candidate. A limit of `0` means no automatic quota.

Explicit model selection and combos are not changed by this priority or by the local
limits. Usage is counted at dispatch — including an attempt that then fails upstream —
in fixed 60-second and 24-hour windows that start at first use. They are not aligned
with the provider's reset time. With environment-based keys, the counters restart when
the gateway restarts. This local API-pool accounting is separate from the browser
web-dispatch limiter, which is unchanged.

### Category Distribution Policies
| Policy | Behavior |
| --- | --- |
| `sticky-spillover` | Pins a `conversation_id` to its active healthy model until `maxConsecutiveTurns` or error, then spills over to the least-loaded healthy candidate. |
| `api-first-then-web` | Strictly tries all healthy `tos: safe` API pool models first; only touches `tos: experimental/web` if all safe APIs are rate-limited, broken, or missing keys. |
| `least-loaded` | Scores candidates by active requests, queue depth, hourly volume, and moving-average latency. |
| `round-robin` | Cycles evenly across all enabled & healthy candidates in the bucket. |
