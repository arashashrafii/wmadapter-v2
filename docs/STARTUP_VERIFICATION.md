# Product startup verification (issue #26)

First checked on 2026-12-13, commit `d67808e`, and re-checked on 2026-12-14,
commit `13862b5` (`origin/main`). Both rounds used a clean temporary clone
outside the worktrees, a temporary `HOME`, a random admin password and **no
provider keys or web sessions**. Neither round ran on a deployment machine,
and no real provider was called. The product server was started only inside
the temporary clone, on port 11555; the main checkout was not touched.

## Prerequisites

- Bash, npm, and Node.js 20.19+ (20.x) or 22.12+ (`README.md`). Round 1 used
  Node 22.23.5; round 2 used Node 24.18.1 (accepted by `install.sh`). Node 20.x
  was not exercised in either round.
- A Chromium or Chrome for web providers: `./install.sh --with-browser`, or set `WMADAPTER_BROWSER_EXECUTABLE`.
- Port 11555 free (`server.port` in `config.yaml`).
- At least one real credential: an API key or a signed-in web session.

## Steps

```bash
./install.sh --with-browser   # neither round used this flag
wmadapter-v2 serve
```

Then finish the first-time setup that the installer prints.

## Results

Round 1 (2026-12-13, `d67808e`): case A had no browser found and no `.env`;
case B copied `.env` unchanged from `.env.example` with Chromium set.
Round 2 (2026-12-14, `13862b5`): case A ran `./install.sh` with no browser
configured (the machine has a system Chrome, but the driver stayed
`simulated`); case B set `WMADAPTER_BROWSER_EXECUTABLE` to that system Chrome.
Neither round-2 case used a `.env` file.

| Check | R1-A simulated | R1-B playwright (`.env`) | R2-A simulated | R2-B playwright (system Chrome) |
|---|---|---|---|---|
| Listens on `127.0.0.1:11555` | yes | yes | yes | yes |
| Driver (`/health`) | `simulated` | `playwright` | `simulated` | `playwright` |
| `/health` | `ok` | `ok` | `ok` | `ok` |
| `/ready` | `ready` | `not_ready` | `ready` (200) | `ready` (200) |
| Dashboard `/` | 200 | 200 | 200 | 200 |
| `/admin/overview` without / with token | 401 / 200 | 401 / 200 | 401 / 200 | 401 / 200 |
| Gateway key from `/admin/settings` | works | returned | works | works |
| `/v1/models` | web and combo models listed | only `auto/*` and combo ids | 19 ids (auto, coding/reasoning, explicit web) | 19 ids (same list) |
| Chat `auto` ("What is 17*3?") | 200 simulated reply | not recorded | 200 simulated reply | 200 simulated reply (fallback, see below) |
| Images `auto` | not recorded | not recorded | 501 `image_generation_not_supported` | 501 `image_generation_not_supported` |

`./install.sh` exited 0 and left `git status` clean in both rounds. Round 2
also ran `npm run typecheck` in the temporary clone: passed. The dashboard
page itself was viewed after sign-in in round 1 case A only.

Differences worth noting:

- Round 1 case B reported `/ready` = `not_ready` and listed only `auto/*`
  models. That case copied `.env.example` unchanged, whose
  `WMADAPTER_PROVIDER_CONFIG_SOURCE=env` empties stored provider credentials.
  Round 2 used only the installer-generated `config.yaml`, so web providers
  start `HEALTHY` and `/ready` says `ready` in both driver modes.
- In round 2, starting a second instance while 11555 was already occupied
  exited with a raw `EADDRINUSE` stack trace (no friendly message). This was
  observed incidentally, not as a deliberate port-conflict test.

## Warning: simulated mode looks ready

This warning is still accurate for text chat, and round 2 extends it to the
playwright driver without a signed-in session:

- Simulated driver: `/ready` says `ready`, `/health` reports
  `"driverMode":"simulated"`, and this request returned HTTP 200 with no real
  provider behind it:

  ```
  model: auto
  reply: [Z.ai Web Chat · glm-5.3-flash · Sandbox Sim] Response for: "What is 17*3?"
  ```

- Playwright driver, no session (round 2 case B): `/health` reported
  `"driverMode":"playwright"`, yet the same chat request still returned
  HTTP 200 with a simulated reply
  (`[DeepSeek Web · deepseek-chat · Sandbox Sim] Response for: "What is 17*3?"`).
  The playwright chat path falls back to the simulated turn on generic
  errors (`src/server/browserDriver.ts`), so driver mode alone does not prove
  a live reply.

One part has improved since round 1: image generation no longer serves a
placeholder. Both round-2 modes returned HTTP 501
(`image_generation_not_supported`) for `auto` image requests, consistent with
the truthful-media fix in #10. The load-limit change in #9 does not affect
this warning.

For a web provider, check that `/health` reports `"driverMode":"playwright"`
and verify a request to the intended model returns a non-simulated reply
(no `Sandbox Sim` marker). For an official API provider, verify a request to
an explicit model using a configured key.

## Secrets

- Git ignores `.env`, `config.yaml`, `data/` and `profiles/`.
- With `wmadapter-v2 serve`, the database was written to `data/` inside the
  checkout (the temporary clone in round 2; removed with it afterwards).
- With `WMADAPTER_PROVIDER_CONFIG_SOURCE=env` (the value in `.env.example`), empty
  variables clear stored provider credentials. Change it before copying the file
  over an existing setup.

## Not verified

Missing here because the environment is absent (no product `config.yaml`, no
credential of any kind in the main checkout):

- Startup with a real API key or a signed-in web session, and any real model
  reply (chat or otherwise). This needs a prepared product `config.yaml` plus
  at least one real credential, then a request whose reply is checked for the
  absence of the `Sandbox Sim` marker.
- The deployment machine, Docker, systemd, VPS and Node 20.x. Round 1 ran on
  Node 22.23.5 and round 2 on Node 24.18.1, both in temporary clones.
- Graceful handling of a port already in use: only the raw `EADDRINUSE`
  crash of a second instance was observed (see above).
