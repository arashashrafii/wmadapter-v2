# Security Policy

## Supported Versions

Security updates and patches are applied to the active `v2` (`main`) branch of **WMAdapter v2**.

| Version | Supported |
| ------- | --------- |
| `2.x` (`main`) | Yes |
| `1.x` (legacy Python) | Security fixes only |

---

## Reporting a Vulnerability

**Please do not open public GitHub issues for security vulnerabilities.**

If you discover a security issue (for example: authentication bypass, SSRF in custom API endpoints, secret leakage in logs/backups, or XSS/CSRF in the Control Plane or `/challenge/:token` flow):

1. Use **GitHub Private Vulnerability Reporting** (`Security` tab -> `Report a vulnerability`) or email the maintainer directly via the contact address on their GitHub profile.
2. Include:
   - Affected endpoint, component, or file path
   - Clear reproduction steps or proof-of-concept request
   - Potential impact (e.g., exposure of decrypted `wmadapter.db` / `store.json` secrets or unauthenticated `/v1/*` access)
3. You can expect an initial acknowledgement within **72 hours** and coordinated disclosure once a fix is verified.

---

## Mandatory VPS Deployment Security Checklist

Before exposing WMAdapter v2 on a public VPS or shared network, verify every item below:

- [ ] **HTTPS / TLS Termination:** Never expose plain HTTP on a public IP. Terminate TLS via **Tailscale Serve**, **Caddy**, or **Nginx** (`docs/vps-deployment.md`).
- [ ] **Strong Admin Password:** Set a unique password (>= 8 characters) during the First-Run Onboarding Wizard or via `WMADAPTER_ADMIN_PASSWORD`. Admin logins are protected by `scrypt` password hashing, `HttpOnly` signed cookies, and IP-keyed brute-force rate limiting.
- [ ] **Rotate / Protect Gateway API Key:** Treat `wm_live_...` Bearer keys like production credentials. Never commit `.env`, `data/wmadapter.db`, or `data/store.json`.
- [ ] **Check Loopback Auth Bypass Behind Reverse Proxies:** `allowLocalhostBypass` only trusts direct loopback (`127.0.0.1` / `::1`) connections **without** an `X-Forwarded-For` header. When running behind a reverse proxy on the same host, keep `X-Forwarded-For` forwarding enabled (or disable `allowLocalhostBypass` in **Logs & Settings**) so proxied internet traffic always requires `Authorization: Bearer <key>`.
- [ ] **Enable Challenge Verification PIN for Public `/challenge/:token` Links:** Set a 4–8 digit PIN in **Logs & Settings** (`challengePinEnabled`) when sending one-time verification links across chat clients or remote devices.
- [ ] **Isolate Master Key & Backups:** Keep `data/.master.key` (mode `0600`) or `WMADAPTER_MASTER_KEY` backed up separately from `data/wmadapter.db`. Never commit `data/` or `profiles/`.
- [ ] **Use Secondary Accounts + Clean Proxies for `experimental/web` Providers:** Especially for **Google AI Studio Web (`ai_studio_web`)**, always use a dedicated secondary account and configure a residential/clean HTTP or SOCKS5 proxy per provider on datacenter VPS IPs.
- [ ] **SSRF Guardrails:** Custom OpenAI-compatible endpoints automatically block cloud metadata endpoints (`169.254.169.254`, `metadata.google.internal`); keep outbound firewall rules restrictive on your VPS.
