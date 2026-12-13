# Security Model & Terms of Service Isolation

WMAdapter v2 is engineered for self-hosted deployments where gateway API keys, upstream provider secrets, and persistent browser cookies must stay protected at rest, in transit, and in logs.

---

## 1. Encryption & Secret Management (`src/server/crypto.ts`)

- **AES-256-GCM Encryption at Rest:** Stored Gemini/Z.ai/Custom API keys, per-provider proxy passwords, Gateway Bearer Keys, and Playwright `storageState` session blobs are encrypted using AES-256-GCM before being written to `data/wmadapter.db` (or `data/store.json` when `WMADAPTER_STORE=json`).
- **Master Key Handling:** Derived from `WMADAPTER_MASTER_KEY` when provided; otherwise WMAdapter auto-generates a cryptographically random 32-byte key in `data/.master.key` with `0600` file permissions.
- **Admin Password Hashing:** Control Plane admin passwords are hashed using `crypto.scrypt` with random per-user salts and verified with `crypto.timingSafeEqual`.
- **Signed Sessions & Challenge Tokens:** Admin cookies (`wmadapter_admin_session`) and one-time `/challenge/:token` claims use HMAC-SHA256 tokens signed with `WMADAPTER_SESSION_SECRET` (or a key derived from the master key).

---

## 2. Authentication, Rate Limiting & Reverse Proxy Safety

- **First-Run Onboarding Gate:** On initial launch (`onboardingComplete: false` and no `WMADAPTER_ADMIN_PASSWORD`), the server requires completing the UI onboarding wizard (`POST /api/onboarding/complete`) with a password of at least 8 characters before exposing admin operations.
- **Brute-Force Protection:** `POST /api/auth/login` enforces per-IP rate limiting against repeated failed login attempts.
- **Cookie Security:** Admin cookies use `HttpOnly`, `SameSite=Lax` (or `SameSite=None; Secure; Partitioned` over HTTPS), and CORS restricts credentialed Control Plane calls to same-origin or loopback hosts.
- **Gateway Bearer Auth & Loopback Bypass:**
  - `/v1/*` routes require `Authorization: Bearer <gatewayKey>`.
  - Direct local requests (`127.0.0.1` / `::1`) bypass Bearer auth **only** when `settings.allowLocalhostBypass === true` **and** `X-Forwarded-For` is absent.
  - Because `app.set("trust proxy", true)` is active, reverse proxies on the same host forwarding `X-Forwarded-For` will never accidentally inherit localhost bypass.
- **One-Time Challenge Links (`/challenge/:token`):** Single-use, short-lived tokens tied to a specific held request (`providerId` + `jti`), with optional 4–8 digit PIN protection (`challengePinEnabled`) configurable in **Logs & Settings**.

---

## 3. Input Validation, SSRF Guardrails & Log Redaction

- **SSRF Validation:** Custom OpenAI-compatible provider base URLs are checked by `isValidOutboundEndpoint()` to block cloud metadata endpoints (`169.254.169.254`, `metadata.google.internal`) and malformed schemes.
- **DOM Snapshot Sanitization:** `extractPlaywrightInteractiveSnapshot()` inspects only interactive element metadata (`tag`, `role`, `aria-label`, `placeholder`, `id`, `data-testid`, truncated text, coordinates) — never cookies, `localStorage`, `<input type="password">`, `<input type="hidden">`, or prompt values.
- **Log & Readiness Redaction:** `redact()` (`src/security.ts`) scrubs passwords, Bearer tokens, cookies, and credential patterns before logs or `/ready` diagnostic responses are emitted.

---

## 4. Terms of Service (ToS) Classification & Safe Isolation

WMAdapter v2 labels every model and provider with an explicit ToS class so users can make informed, policy-compliant routing decisions:

| Classification | Providers | Nature |
| --- | --- | --- |
| **`tos: safe`** | `gemini_api`, `z_ai_api`, Custom OpenAI APIs (NVIDIA NIM, Groq, OpenRouter) | Official developer APIs called with your own API keys. Compliant with standard API terms. |
| **`tos: experimental/web`** | `deepseek_web`, `qwen_web`, `z_ai_web`, `ai_studio_web` | Automated browser sessions interacting with web chat UIs. May conflict with upstream web-UI terms of service or trigger Captchas / account restrictions if abused. |

### How to Enforce Strict ToS Safety
1. **Use `coding/safe-api` or `allowExperimentalWeb: false`:** Built-in `coding/safe-api` and any custom combo with **Allow Experimental Web** toggled off will **never** touch browser providers.
2. **Use `api-first-then-web` on Category Buckets:** Keeps daily traffic on `tos: safe` official free APIs (`gemini-4-hydrogen`, `glm-4.7-flash`, NIM, Groq) and only uses browser sessions as overflow when safe quotas are exhausted.
3. **Protect Personal Accounts:** Never run automated browser sessions (`experimental/web`) against your primary personal or organizational account — especially for **Google AI Studio Web (`ai_studio_web`)**, where a secondary Google account and clean HTTP/SOCKS5 proxy are strongly recommended.
4. **Emergency Web Pause:** Use the **Pause All Web Providers** control in the Control Plane header / Overview at any time to halt all browser automation instantly while keeping `tos: safe` API pools online.
