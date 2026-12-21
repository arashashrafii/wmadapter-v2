# Configuration & Environment Variables

WMAdapter v2 combines three configuration layers:

1. **Runtime Environment Variables** (`.env` or process environment) — network binding, storage paths, encryption secrets, and browser tuning.
2. **YAML Startup Config** (`config.yaml`, `config.example.yaml`, or `WMADAPTER_CONFIG`) — default provider/limit settings loaded at boot (`src/config.ts`).
3. **Persisted Control Plane Store** (`data/wmadapter.db` or `data/store.json`) — all runtime dashboard configuration (API keys, proxies, combos, category policies, anti-bot pacing, selector profiles, and settings).

---

## 1. Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `0.0.0.0` (or `127.0.0.1` via `wmadapter-v2 serve`) | Interface the HTTP/WebSocket server binds to |
| `PORT` | `3000` (or `11555`/`11556` via `wmadapter-v2 serve`) | TCP port for the gateway, Control Plane UI, and WebSockets |
| `WMADAPTER_CONFIG` | `config.yaml`, then `config.example.yaml` | Explicit path to the startup YAML configuration file |
| `WMADAPTER_DATA_DIR` | `data` | Directory holding `wmadapter.db` (or `store.json`) and `.master.key` |
| `WMADAPTER_PROFILES_DIR` | `profiles` | Directory holding persistent Chromium `user-data-dir` folders per web provider |
| `WMADAPTER_STORE` | *(SQLite default)* | Set to `json` to force `data/store.json`, or `sqlite` to fail fast if `node:sqlite` is unavailable |
| `WMADAPTER_MASTER_KEY` | *(auto-generated `data/.master.key`)* | Passphrase used to derive the AES-256-GCM key for encrypting stored secrets |
| `WMADAPTER_SESSION_SECRET` | *(derived from master key)* | HMAC-SHA256 secret for admin session cookies and `/challenge/:token` links |
| `WMADAPTER_ADMIN_PASSWORD` | *(unset; uses onboarding wizard)* | Optional env-level admin password overriding the DB password hash and skipping onboarding |
| `WMADAPTER_API_KEY` | *(auto-generated `wm_live_...`)* | Initial or override Bearer key for `/v1/*` gateway requests |
| `WMADAPTER_PUBLIC_BASE_URL` | `""` | Public HTTPS origin (e.g. `https://ai.yourdomain.com`) used when building `/challenge/:token` links |
| `WMADAPTER_BROWSER_EXECUTABLE` | *(Playwright bundled Chromium)* | Path to an existing Chrome/Chromium binary (e.g. `/usr/bin/google-chrome`) |
| `WMADAPTER_BROWSER_HEADLESS` | *(see note)* | Unset: background Playwright-owned browsers run headless, while interactive sign-in streams and the shared Qwen browser run headed (on `DISPLAY`, or a private Xvfb). `true` makes every launch headless (including interactive); `false` makes all browsers headed. The Docker compose file sets `false` so launches are headed under its Xvfb (issue #56) |
| `WMADAPTER_PROXY_URL` | *(unset)* | Process-wide egress proxy (`http://host:port`, optional `user:pass@`) used by API calls and browser launches whenever the provider has no proxy of its own. Falls back to `HTTPS_PROXY`/`https_proxy`/`HTTP_PROXY`/`http_proxy`/`ALL_PROXY`/`all_proxy`; `NO_PROXY`/`no_proxy` still bypasses it for matching hosts. In Docker the proxy is only reachable over `network_mode: host` (see [vps-deployment.md](vps-deployment.md#6a-process-wide-egress-proxy-docker)) |
| `WMADAPTER_QWEN_CDP` | `true` | Set to `false` to use a Playwright-owned browser for Qwen instead of the shared Chromium reached over CDP. An authenticated Qwen proxy (username set) also falls back to the Playwright-owned browser, because Chromium launched over CDP cannot receive proxy credentials |
| `WMADAPTER_HUMANIZE_SPEED` | `1` | Multiplier for typing and pointer delays (`0` disables delays in automated tests) |
| `WMADAPTER_PAGE_SETTLE_MS` | `25000` | Max milliseconds to wait for a web provider SPA/challenge page to settle |
| `WMADAPTER_PROVIDER_TIMEOUT_MS` | `180000` | Max milliseconds to wait for a web provider response |
| `WMADAPTER_SESSION_IDLE_MS` | `300000` | Idle timeout (ms) before closing a warm Chromium session |
| `WMADAPTER_MAX_CONVERSATION_TABS` | `8` | Maximum conversation tabs per browser profile, excluding its base page. Opening another tab closes the least recently used conversation tab. |
| `WMADAPTER_CONVERSATION_TAB_IDLE_MS` | Value of `WMADAPTER_SESSION_IDLE_MS` | Idle timeout (ms) per conversation tab, measured after its turn finishes. Expired or evicted tabs reopen on the next turn. |
| `WMADAPTER_OPENCODE_CONTEXT_BUDGET_CHARS` | `48000` | Default context budget (chars) for OpenCode clients |
| `WMADAPTER_WEB_CONTEXT_BUDGET_CHARS` | `12000` | Default context budget (chars) for web turns |

### CLI-Only Environment Variables (`bin/wmadapter.mjs`)

- `WMADAPTER_URL` — Target gateway URL (default `http://127.0.0.1:11555`)
- `WMADAPTER_ADMIN_TOKEN` — Admin Bearer token printed by `wmadapter-v2 login`
- `WMADAPTER_BIN_DIR` — Install target used by `./install.sh` (default `~/.local/bin`)

---

## 2. How `config.yaml` Works

`src/config.ts` (`loadConfig()`) checks `WMADAPTER_CONFIG`, then `config.yaml`, then `config.example.yaml`.

Active sections read by `loadConfig()`:
- `server.api_key` (overridden by `WMADAPTER_API_KEY`), `server.async_job_retention_ms`
- `deepseek` (`chat_url`, `timeout_ms`, `system_prompt`)
- `qwen` (`chat_url`, `timeout_ms`, `default_model`, `models`, `image_generation_verified`, `image_generation_verified_models`)
- `providers` (`default`, `enabled`, `enabled_models`, `queue_capacity`, `queue_wait_timeout_ms`)
- `limits` (`max_input_chars`, `max_output_chars`, `context_budget_chars`, `context_budget_profiles`)

> **Important difference between `npm run dev`/`npm start` and `wmadapter-v2 serve`:**
> `loadConfig()` always reads bind host/port from `HOST` and `PORT` (defaulting to `0.0.0.0:3000`), ignoring `server.host` and `server.port` inside `config.yaml`. When you launch via `wmadapter-v2 serve` (or `npm run start:product` / `npm run start:test`), `bin/wmadapter.mjs` parses `server.host` and `server.port` from `config.yaml` (or `config.test.yaml`) and passes them to the server process as `HOST` and `PORT`.

### Process-wide Egress Proxy

`WMADAPTER_PROXY_URL` points every outbound connection at one proxy without
touching each provider: the API client (undici `ProxyAgent`, HTTP/HTTPS proxies
only) and Playwright/Chromium launches (HTTP, HTTPS or SOCKS5) use it when that
provider has no proxy configured. An explicitly configured per-provider proxy
always wins, so dashboard proxies stay optional overrides.

- `NO_PROXY` (or `no_proxy`) is honoured for the env proxy only: comma-separated
  `host`, `.domain`, `host:port` or `*` entries skip it. An explicit provider
  proxy ignores `NO_PROXY`. It applies to both the API client and browser
  launches: a provider whose `loginUrl` host matches gets a direct browser, and
  a proxied browser is started with the matching Chromium
  `--proxy-bypass-list`. Use it when a proxy exit is blocked by one provider
  (e.g. DeepSeek's CloudFront `403`) while the rest of the traffic needs the
  proxy; see
  [vps-deployment.md](vps-deployment.md#when-one-provider-is-blocked-through-the-proxy-eg-deepseek).
- To change it, edit the container's `WMADAPTER_PROXY_URL` and recreate the
  container. To disable it, unset the variable (`docker run` without `-e`, or
  `WMADAPTER_PROXY_URL=` in `.env` / compose) and recreate. Leaving the
  conventional `HTTP_PROXY` variables set keeps the fallback active.
- Credentials can be embedded in the URL (`http://user:pass@host:port`); they
  are never logged. Prefer the provider proxy form when you need per-provider
  credentials.

## Docker Sign-In Notes

The Docker image bundles the Chromium that matches the Playwright driver in
`package.json` (the base image is pinned to the same Playwright version; do
not hard-code an old `WMADAPTER_BROWSER_EXECUTABLE` chromium path). Compose
sets `WMADAPTER_BROWSER_HEADLESS=false` and `WMADAPTER_QWEN_CDP=true`: under
the container Xvfb every launch is headed, which is what provider login
walls expect. Launches carry a software WebGL fallback
(`--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader`) so
GPU-less containers/Xvfb still expose a functional WebGL instead of null
contexts. If Qwen repeatedly rejects its Access Verification puzzle,
set a clean/residential egress proxy for `qwen_web` in the dashboard
(Providers → proxy) — puzzle solving stays manual; there is no bypass.

Interactive sign-in is available for every web provider from
**Providers & Auth → Login** (`/ws/browser-auth/<provider>`): DeepSeek, Qwen,
Google AI Studio and Z.ai open the same live browser viewport, and
**Save session** stores the encrypted `storageState`. Qwen keeps its shared
CDP-attached Chromium; the others run in a Playwright-owned persistent
context. On restore, saved cookies are loaded for every provider, and saved
origin `localStorage` is imported once for DeepSeek (canonical `userToken`
envelope), AI Studio and Z.ai. Qwen's CDP profile remains the source of truth
for its session and does not import origin storage.
