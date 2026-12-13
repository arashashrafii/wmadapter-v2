# Product startup verification (issue #26)

Checked on 2026-12-13, commit `d67808e`, in a clean clone on a Linux cloud
machine (Node 22.23.5). It used a temporary `HOME`, a random admin password and
**no provider keys or web sessions**. It was not run on a deployment machine, and
no real provider was called.

## Prerequisites

- Bash, npm, and Node.js 20.19+ (20.x) or 22.12+ (`README.md`). Only 22.23.5 was checked here.
- A Chromium or Chrome for web providers: `./install.sh --with-browser`, or set `WMADAPTER_BROWSER_EXECUTABLE`.
- Port 11555 free (`server.port` in `config.yaml`).
- At least one real credential: an API key or a signed-in web session.

## Steps

```bash
./install.sh --with-browser   # this check ran ./install.sh without the flag
wmadapter-v2 serve
```

Then finish the first-time setup that the installer prints.

## Results

| Check | No browser found, no `.env` | `.env` copied unchanged from `.env.example`, Chromium set |
|---|---|---|
| Listens on `127.0.0.1:11555` | yes | yes |
| Driver | `simulated` | `playwright` |
| `/health` | `ok` | `ok` |
| `/ready` | `ready` | `not_ready` |
| Dashboard `/` | 200 | 200 |
| `/admin/overview` without / with token | 401 / 200 | 401 / 200 |
| Gateway key from `/admin/settings` | works | returned |
| `/v1/models` | web and combo models listed | only `auto/*` and combo ids |

`./install.sh` exited 0 and left `git status` clean. The dashboard page was viewed
after sign-in in the first case only.

## Warning: simulated mode looks ready

With no browser found, the gateway starts with a simulated driver. In the check
above, `/ready` said `ready` and this request returned HTTP 200 with no real
provider behind it:

```
model: auto
reply: [Z.ai Web Chat · glm-5.3-flash · Sandbox Sim] Response for: "What is 17*3?"
```

For a web provider, check that `/health` reports `"driverMode":"playwright"`
and verify a request to the intended model. For an official API provider,
verify a request to an explicit model using a configured key.

## Secrets

- Git ignores `.env`, `config.yaml`, `data/` and `profiles/`.
- With `wmadapter-v2 serve`, the database was written to `data/` inside the checkout.
- With `WMADAPTER_PROVIDER_CONFIG_SOURCE=env` (the value in `.env.example`), empty
  variables clear stored provider credentials. Change it before copying the file
  over an existing setup.

## Not verified

- Startup with real keys or web sessions, and any real model reply.
- The deployment machine, Docker, systemd, VPS and Node 20.
- A port that is already in use.
