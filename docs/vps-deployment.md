# VPS & Production Deployment Guide

## Isolated Docker sign-in persistence verification (#70)

The repository includes mock-based coverage for headed sign-in launch and
storage-state restoration in `tests/provider-signin-parity.test.ts`. These
tests do not contact providers or prove that a real account login succeeds.
For real verification, use a disposable checkout and temporary Compose file
with temporary host directories. Never reuse the product `data/` or
`profiles/` directories.

1. Build the image from the commit under test and record `git rev-parse HEAD`
   and `docker image inspect`'s image ID.
2. Create temporary `data` and `profiles` directories with owner-only
   permissions. Copy `docker-compose.yml` to a temporary directory and change
   the published port to `127.0.0.1:11556:3000`, set `container_name` to a
   unique temporary name, and replace both bind mounts with those temporary
   directories. Do not copy `.env` or any product state.
3. Start this isolated compose project, open its local dashboard preview, and
   have the account owner sign in to DeepSeek, AI Studio, and Z.ai individually
   and select **Save session**. Do not automate login or record credentials.
4. For each provider, confirm the dashboard reports the saved session, restart
   only the isolated gateway with `docker compose restart`, then issue the
   provider's configured test request. Record preview opened, owner login
   completed, save completed, post-restart request outcome, and any sanitized
   provider error separately. A failed upstream request does not by itself
   establish a session-restore failure.
5. Mark a provider blocked if the preview, owner account, or provider network
   access is unavailable. State the exact stage and sanitized evidence. Never
   describe a blocked or failed provider as successful.
6. Stop and remove the temporary Compose project and its temporary directories
   after recording results. Verify the product directories were not mounted.

The automated verification command is
`node --import tsx --test tests/provider-signin-parity.test.ts`. Its result
must be reported separately from the owner-driven Docker verification.

WMAdapter v2 is designed to run cleanly on a self-hosted Linux VPS using Docker Compose (recommended for Playwright Chromium + Xvfb isolation) or bare-metal Node.js.

---

## 1. Recommended VPS Specifications

| Component | Minimum (API-Only / Light Web) | Recommended (Multi-Browser Playwright) |
| --- | --- | --- |
| **CPU** | 1 vCPU | 2+ vCPU |
| **RAM** | 1 GB | **2–4 GB** |
| **Shared Memory (`/dev/shm`)** | 512 MB | **1 GB (`shm_size: "1gb"`)** |
| **Disk** | 4 GB | 10+ GB (Chromium image + persistent browser profiles) |
| **OS** | Ubuntu 22.04 / 24.04 LTS or Debian 12 | Ubuntu 24.04 LTS |

> **Why `shm_size: "1gb"` matters:** Chromium uses `/dev/shm` heavily for renderer tabs. Docker's default 64 MB `/dev/shm` can cause tab crashes during multi-turn Playwright sessions; `docker-compose.yml` configures `shm_size: "1gb"` out of the box.

---

## 2. Option A: Docker Compose Deployment (Recommended)

The included `Dockerfile` uses `mcr.microsoft.com/playwright:v1.52.0-noble`, compiles both the Vite client and TypeScript server, and launches under `xvfb-run` (`1280x800x24`) so headful/stealth browser sessions work seamlessly on headless servers.

```bash
git clone https://github.com/arashashrafii/wmadapter-v2.git
cd wmadapter-v2
cp .env.example .env
```

Edit `.env` to set your public HTTPS URL (used when generating remote `/challenge/:token` verification links) and optional bootstrap secrets:

```dotenv
HOST=0.0.0.0
PORT=3000
WMADAPTER_PUBLIC_BASE_URL=https://ai.yourdomain.com
# Optional: set WMADAPTER_MASTER_KEY for portable encrypted backups
```

`PORT=3000` above is the container-internal listen port (matching `PORT: "3000"` in `docker-compose.yml`). By default, Docker Compose publishes the service on host port **11555** (`"11555:3000"` in `docker-compose.yml`, matching the product port); change the left-hand side of that mapping if you need a different host port.

Start the service:

```bash
docker compose up -d --build
```

Verify health and readiness (via the default external/host port 11555):

```bash
curl http://127.0.0.1:11555/health
curl http://127.0.0.1:11555/ready
```

Persistent state is mounted into two host directories defined in `docker-compose.yml`:
- `./data` -> `/app/data` (`wmadapter.db` + `.master.key`)
- `./profiles` -> `/app/profiles` (persistent Playwright Chromium `user-data-dir` per web provider)

---

## 3. Option B: Bare-Metal Node.js (Without Docker)

1. Install **Node.js 20+** and Playwright Chromium OS dependencies:
   ```bash
   npm install
   npm install --no-save playwright
   npx playwright install chromium
   npx playwright install-deps chromium
   ```
   *(On Linux without a desktop environment, install `xvfb` and wrap startup with `xvfb-run -a --server-args="-screen 0 1280x800x24" npm start` if running headful Chromium.)*
2. Build and start:
   ```bash
   npm run build
   NODE_ENV=production npm start
   ```

---

## 4. HTTPS Reverse Proxy Configuration

Never expose WMAdapter v2 over plain HTTP on a public IP. Place it behind **Tailscale Serve**, **Caddy**, or **Nginx** so:
- Admin session cookies (`Secure`, `HttpOnly`) work safely.
- **Server-Sent Events (SSE)** streams are **not buffered** (critical for Stream-Hold heartbeats).
- **WebSockets** (`/ws/browser-auth/*` and `/ws/challenge-auth/*`) upgrade cleanly.
- `X-Forwarded-For` and `X-Forwarded-Proto` are forwarded accurately so `allowLocalhostBypass` never treats proxied internet requests as local loopback traffic.

### Option 1: Tailscale Serve (Zero-Config Private HTTPS)
Ideal for personal VPS setups where only your own devices and agents access the gateway:

```bash
tailscale serve --bg 11555
```

Set `WMADAPTER_PUBLIC_BASE_URL` (or **Logs & Settings -> Challenge Link Public Base URL**) to your `https://<machine>.<tailnet>.ts.net` URL.

### Option 2: Caddy (Automatic Let's Encrypt HTTPS)

`/etc/caddy/Caddyfile`:

```caddyfile
ai.yourdomain.com {
    reverse_proxy 127.0.0.1:11555 {
        flush_interval -1
        transport http {
            read_timeout 20m
            write_timeout 20m
        }
    }
}
```

### Option 3: Nginx (With SSE & WebSocket Pass-Through)

```nginx
server {
    listen 443 ssl http2;
    server_name ai.yourdomain.com;

    # ssl_certificate / ssl_certificate_key managed by Certbot

    location / {
        proxy_pass http://127.0.0.1:11555;
        proxy_http_version 1.1;

        # WebSocket support for /ws/browser-auth/* and /ws/challenge-auth/*
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";

        # Preserve client identity & origin for auth + challenge URLs
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Disable buffering for SSE Stream-Hold & keepalive heartbeats
        proxy_buffering off;
        proxy_cache off;
        chunked_transfer_encoding on;

        # Allow long-running challenge holds (default watchdog 900s)
        proxy_read_timeout 960s;
        proxy_send_timeout 960s;
    }
}
```

---

## 5. Configuring `Public Base URL` for Remote Challenge Links

When a browser session hits a Captcha mid-stream, `ChallengeLinkManager` constructs a one-time URL:
1. If `settings.publicBaseUrl` (or `WMADAPTER_PUBLIC_BASE_URL`) is set, it uses that exact origin (e.g., `https://ai.yourdomain.com/challenge/<token>`).
2. Otherwise, it falls back to the incoming request's `X-Forwarded-Proto` + `X-Forwarded-Host` / `Host`.

Set this explicitly in **Logs & Settings -> Challenge Link Public Base URL** so links emitted to CLI tools remain clickable from your laptop or phone.

---

## 6. Per-Provider HTTP / SOCKS5 Proxies

Datacenter VPS IP ranges are frequently challenged by Cloudflare or Google login checks. In **Providers & Auth**, every browser-backed provider (`deepseek_web`, `qwen_web`, `z_ai_web`, `ai_studio_web`) supports an isolated proxy configuration:
- **Proxy URL:** `http://host:port`, `https://host:port`, or `socks5://host:port`
- **Optional Username & Password:** Password is encrypted at rest via AES-256-GCM before storage in `data/wmadapter.db`.

> **Google AI Studio Web (`ai_studio_web`):** Disabled by default (`enabled: false`). Before enabling it on a VPS, configure a clean residential/ISP proxy and sign in with a **dedicated secondary Google account**.

---

## 6a. Process-wide Egress Proxy (Docker)

When the host already has one proxy for all egress (VPN/proxy setup on the
local machine), point the whole container at it instead of configuring every
provider:

```bash
WMADAPTER_PROXY_URL=http://127.0.0.1:2080
```

API calls and browser launches use it whenever a provider has no proxy of its
own; per-provider dashboard proxies still override it (they remain optional).
`NO_PROXY` is honoured for the env proxy. Unset the variable and recreate the
container to go back to direct egress. The port (`2080` here) is only an
assumption: use whatever your local proxy listens on.

### When one provider is blocked through the proxy (e.g. DeepSeek)

A proxy exit can be rejected by a provider's edge even though the rest of the
internet works through it. DeepSeek's CloudFront answers a blocked exit with
`403 ERROR - The request could not be satisfied` / `Request blocked`, while the
same host's direct egress gets through. Exclude just that provider's domains
instead of dropping the proxy for everything:

```bash
WMADAPTER_PROXY_URL=http://127.0.0.1:2080
WMADAPTER_NO_PROXY=deepseek.com,api.deepseek.com
```

Depending on your compose file the variable is wired as `NO_PROXY` (or
`no_proxy`); both spellings are read. Entries are the usual comma-separated
`host`, `.domain`, `host:port` or `*` forms, and they apply to **both** the API
client and the sign-in browser:

- The browser launch for a provider whose `loginUrl` host matches skips the env
  proxy entirely; other providers keep using it.
- When the proxy is still used, the list is forwarded to Chromium as
  `--proxy-bypass-list`, so requests to the listed hosts go direct inside the
  same browser session (e.g. `chat.deepseek.com` direct while the rest of the
  page's traffic uses the proxy).
- A per-provider proxy configured in the dashboard always wins and ignores
  `NO_PROXY`.

Only do this when the host's direct route to that provider actually works
(test with `curl --noproxy '*' -I https://chat.deepseek.com/`: `202`/`200` is
fine, `403` means the direct IP is blocked too and you need a different egress
instead). DeepSeek sign-in also depends on an egress IP DeepSeek accepts, so a
residential/VPN exit is the alternative when both routes are blocked.

### Why `network_mode: host` is required

A proxy bound to `127.0.0.1` on the host is not reachable from a bridged
container, and `host.docker.internal` does not exist on plain Linux Docker.
The container therefore has to share the host network namespace:

```yaml
services:
  wmadapter:
    network_mode: host
    environment:
      PORT: "11555"
      HOST: "0.0.0.0"
      WMADAPTER_PROXY_URL: "${WMADAPTER_PROXY_URL:-}"
    # no `ports:` mapping with host networking
```

With host networking the server listens directly on host port `11555`
(`PORT`), so remove the `ports:` mapping and keep the same bind mounts for
`./data` and `./profiles`. Make sure nothing else on the host uses `11555`.
If the proxy is bound to a LAN address instead of loopback, a bridged
container with `WMADAPTER_PROXY_URL=http://<host-lan-ip>:2080` also works and
avoids host networking.
