# Product startup verification (issue #26)

> Historical verification records below preserve the Node versions used at the
> time of each round. The current supported and CI-verified runtime is Node.js 26.

Deployment checklist for starting the product gateway from a clean checkout.
Checked in four rounds, each in a clean temporary clone outside the
worktrees, with a temporary `HOME` and a random throwaway dashboard password.
Rounds 1–3 used **no provider keys or web sessions**. Round 4 additionally
tried the machine's existing `.env` provider configuration (see below):

- Round 1 (2026-12-13, `d67808e`): simulated and playwright cases.
- Round 2 (2026-12-14, `13862b5`): installer-generated `config.yaml` only
  (no `.env` used); playwright case used the system Chrome.
- Round 3 (2026-12-14, `bc9d881`, current `origin/main` at check time):
  same method as round 2. The product server ran only inside the temporary
  clone, on port 11555; clones were deleted afterwards, together with the
  databases and keys they generated. No real provider was called in any
  round, and no checkout's `data/`, `profiles/` or secret files were read,
  copied or touched.
- Round 4 (2026-12-14, `e4d8c68`): the machine's existing `.env` was copied
  byte-for-byte into the temporary clone as the provider-configuration
  source (values never read, printed, logged or committed), first as-is and
  then with the two official API pools enabled **in the clone copy only**.
  Explicit official-API requests were made; no live reply was obtained
  (details below). The clone, its home directory and the copied `.env` were
  deleted afterwards; the original checkout's `.env` was not modified.
- Round 5 (2026-12-15, `e4d8c68`, main checkout in product mode): the
  checkout's own `config.yaml` (created by `./install.sh`) with real
  credentials entered by the owner through the dashboard. Every checklist
  item that only needs this machine is now done, including real provider
  replies (details below). Remaining unverified items are listed at the end
  of the round-5 section.

`config.yaml` does not exist in the worktree or the main checkout (checked by
file name only). Preparing it in the checkout that will actually run is
checklist item 2 below, and is a prerequisite for the blocked items.

## Prerequisites

- Bash, npm, and Node.js 20.19+ (20.x) or 22.12+ (`README.md`, enforced by
  `install.sh`). Rounds used Node 22.23.5 (R1), 24.18.1 (R2) and 24.18.1 (R3).
  Node 20.x was **not** exercised in any round.
- A Chromium or Chrome for web providers: `./install.sh --with-browser`, or
  set `WMADAPTER_BROWSER_EXECUTABLE` to an existing Chrome.
- Port 11555 free (`server.port` in `config.yaml`), or change that port first.
- At least one real credential for a live provider reply: an official API key
  entered in the dashboard, or a web provider signed in through the dashboard.

## Steps

```bash
./install.sh --with-browser   # --with-browser is optional if Chrome exists
wmadapter-v2 serve
```

In another terminal, finish the first-time setup the installer prints:

```bash
read -rsp 'Dashboard password: ' password; printf '\n'
printf '%s' "$password" | wmadapter-v2 setup
WMADAPTER_ADMIN_TOKEN="$(printf '%s' "$password" | wmadapter-v2 login)"
unset password
```

Then open `http://127.0.0.1:11555`, sign in, and configure providers under
**Providers & Auth**.

## Deployment checklist

`done` = exercised and observed working in the round-3 temporary clone on
`bc9d881` (or an earlier round where noted). `blocked` = cannot be completed
here because the exact prerequisite in the last column is missing; no
credential of any kind was available to, or used by, these checks.

| # | Item | Status | Exact prerequisite to unblock |
|---|---|---|---|
| 1 | Install and build from a clean checkout (`./install.sh` exits 0, `git status` stays clean) | done | For a repeat on the target machine: Node.js 20.19+ (20.x) or 22.12+ and npm (`install.sh` enforces this) |
| 2 | Prepared product `config.yaml` in the checkout that will run | done (main checkout, round 5: created by `./install.sh`; rounds 1–4 created it only inside temporary clones) | For a different deployment checkout: run `./install.sh` there, or place a reviewed `config.yaml` and adjust `server.port` if 11555 is taken |
| 3 | Product server listens on `127.0.0.1:11555` | done (temp clone) | On the target machine: port 11555 free, or a different `server.port` in its `config.yaml` (item 2) |
| 4 | `GET /health` returns `status: ok` and reports the real `driverMode` | done (`simulated` in case A, `playwright` in case B) | For web providers: a browser found via `--with-browser` or `WMADAPTER_BROWSER_EXECUTABLE` (case B used the system Chrome) |
| 5 | `GET /ready` returns 200 `ready` | done (both modes; note the API pools correctly show `NEEDS_AUTH` with no keys configured) | — |
| 6 | Dashboard served at `/` and first-time setup + sign-in work (`setup`/`login` CLI) | done (HTTP 200; setup and login exercised; the page was viewed after sign-in in round 1 case A only) | — |
| 7 | `/admin/overview` rejects unauthenticated calls (401) and accepts the admin token (200) | done (both modes) | — |
| 8 | Gateway API key issued via `/admin/settings` authenticates `/v1/*` calls | done (both modes) | — |
| 9 | `GET /v1/models` lists the gateway models | done (19 ids, identical list in both modes) | — |
| 10 | Simulated-ready warning re-verified against current main (no live reply masquerading as ready) | done — warning still accurate, see below | — |
| 11 | Image requests are not served a placeholder (`auto` → 501 `image_generation_not_supported`) | done (both modes, rounds 2–3) | For live images: a provider/credential that supports image generation (item 13) |
| 12 | `npm run typecheck` passes | done in the round-3 temp clone on `bc9d881` (exit 0); this branch changes only this document | — |
| 13 | **Real provider reply**: a chat request to an explicit model returns a non-empty reply with no `Sandbox Sim` marker | **done** (round 5, main checkout: explicit `glm-4.7-flash`, `gemini-4-hydrogen` and `gemini-3.6-flash` all returned the correct answer with no marker; `auto` routed to a real API model too — one exception: `gemini-3.8-flash` returned a generic HTTP 503) | — (was blocked on a credential the provider accepts through the configured route; satisfied in round 5) |
| 14 | Runs on the deployment target (machine, Docker, systemd or VPS) | **blocked** | A target machine/VPS (or Docker/systemd setup per `docs/vps-deployment.md`) to install onto; all rounds so far ran in temporary clones on a development host |
| 15 | Node.js 20.x exercised end-to-end | **blocked** | Run items 1–9 under Node 20.19+ (20.x line); rounds used Node 22/24 |
| 16 | Graceful behaviour when port 11555 is already in use | **blocked** (only observed incidentally in round 2: a second instance died with a raw `EADDRINUSE` stack trace; not re-tested in round 3) | A deliberate port-conflict test on the target: occupy 11555, start the server, record the failure mode — or free the port / change `server.port` (item 2) before starting |

## Round-3 results (`bc9d881`, temporary clone)

Case A ran `./install.sh` with no browser configured (the host has a system
Chrome, but the driver stayed `simulated`). Case B restarted the same clone
with `WMADAPTER_BROWSER_EXECUTABLE` pointing at that system Chrome. Neither
case used a `.env` file.

| Check | R3-A simulated | R3-B playwright (system Chrome) |
|---|---|---|
| Listens on `127.0.0.1:11555` | yes | yes |
| Driver (`/health`) | `simulated` | `playwright` |
| `/health` | `ok` | `ok` |
| `/ready` | `ready` (200) | `ready` (200) |
| Dashboard `/` | 200 | 200 |
| `/admin/overview` without / with token | 401 / 200 | 401 / 200 |
| Gateway key from `/admin/settings` | obtained, works | obtained, works |
| `/v1/models` | 19 ids | 19 ids (identical list: `auto/*`, `coding/*`, `reasoning/deep`, explicit web models) |
| Chat `auto` ("What is 17*3?") | 200 simulated reply | 200 with **empty** content (routed model `qwen-chat`) — not a real reply |
| Chat `deepseek-chat` (explicit) | not run | 200 simulated reply (see warning) |
| Images `auto` | 501 `image_generation_not_supported` | 501 `image_generation_not_supported` |

`./install.sh` exited 0 and left `git status` clean; `npm run typecheck`
exited 0 in the temporary clone.

Differences worth noting:

- Round 1 case B reported `/ready` = `not_ready` and listed only `auto/*`
  models. That case copied `.env.example` unchanged, whose
  `WMADAPTER_PROVIDER_CONFIG_SOURCE=env` empties stored provider credentials.
  Rounds 2–3 used only the installer-generated `config.yaml`, so web
  providers start `HEALTHY` and `/ready` says `ready` in both driver modes
  and the full model list is present.
- In round 2, starting a second instance while 11555 was already occupied
  exited with a raw `EADDRINUSE` stack trace (no friendly message). Observed
  incidentally; see checklist item 16.
- The load-limit change in #9 and the Python parity tests merged in #30 do
  not affect these checks. The mainline changes since round 2 are test-only
  (Python parity), so round-3 results match round 2 except for the chat
  routing noted in the warning.

## Round-4 results (`e4d8c68`, temporary clone with the existing `.env`)

The clone's `config.yaml` was created by `./install.sh` (exit 0); the
machine's existing `.env` was then copied in mechanically (values never
read, printed or logged) as `WMADAPTER_PROVIDER_CONFIG_SOURCE=env` selects
it. Phase 1 ran that configuration as-is; phase 2 additionally set
`WMADAPTER_GEMINI_ENABLED` and `WMADAPTER_ZAI_API_ENABLED` to `true` **in the
clone copy only** (the original file still has them `false`).

| Check | Phase 1 (as-is) | Phase 2 (API pools enabled in clone) |
|---|---|---|
| `/health` | `ok`, `driverMode: playwright` | `ok`, `driverMode: playwright` |
| `/ready` providers | `gemini_api`/`z_ai_api`: `DISABLED`; web providers `HEALTHY` | both API pools `HEALTHY` |
| Dashboard `/`, `/admin/overview` 401/200, gateway key | all pass | all pass |
| `/v1/models` | 22 ids (no Gemini API ids) | 29 ids (Gemini and GLM API ids appear) |
| Chat `deepseek-chat` (explicit web) | HTTP 200 with `Sandbox Sim` marker — simulated, not live | not re-run |
| Chat `gemini-3.8-flash` (explicit API) | pool disabled | HTTP 503 `server_error` (~13 s; retry identical) |
| Chat `glm-4.7-flash` (explicit API) | pool disabled | HTTP 503 `server_error` (~10 s) |
| Chat `auto` | HTTP 200 after ~27 s, `Sandbox Sim` marker present (simulated fallback) | HTTP 200, `Sandbox Sim` marker present (simulated fallback) |

No real provider reply was obtained in either phase. The gateway surfaces
both API failures as a generic 503 without the upstream detail, so the exact
cause (keys rejected, models unavailable to the keys' tier, or the configured
proxy route unreachable) cannot be distinguished from outside; checklist
item 13 therefore stays blocked until a credential the provider accepts
through the configured route is supplied, or a web provider is signed in
inside the running checkout. The temporary clone, its home directory and the
copied `.env` were deleted afterwards, and port 11555 was left free.

## Round-5 results (`e4d8c68`, main checkout in product mode)

The product server ran from the main checkout (`./install.sh` had created
its `config.yaml`; system Chrome via `WMADAPTER_BROWSER_EXECUTABLE`). The
owner enabled the official API providers and entered real credentials
through the dashboard; the verifier never saw them. `/health` reported
`driverMode: playwright`, `/ready` reported both API pools `HEALTHY`, the
dashboard served HTTP 200, unauthenticated `/admin/overview` returned 401,
and `/v1/models` listed 29 ids. Probes used the loopback bypass for `/v1/*`
(no gateway key was needed or handled). Prompt for every probe:
"What is 17*3? Reply with just the number." Only status, returned model,
finish reason, content length and marker presence were recorded.

| Probe | HTTP | Returned model | Result |
|---|---|---|---|
| `glm-4.7-flash` (explicit) | 200 (~4 s) | `glm-4.7-flash` | body is `51`, no `Sandbox Sim` marker — real reply |
| `gemini-4-hydrogen` (explicit) | 200 (~5 s) | `gemini-4-hydrogen` | body is `51`, no marker — real reply |
| `gemini-3.6-flash` (explicit) | 200 (~29 s) | `gemini-3.6-flash` | body is `51`, no marker — real reply |
| `gemini-3.8-flash` (explicit) | 503 (~1 s) | — | generic `server_error`; single-model anomaly, pool otherwise healthy |
| `auto` | 200 (~7 s) | `glm-4.5-flash` | body is `51`, no marker — real reply via automatic routing |

Checklist item 13 is satisfied by this round. Still **not** verified (items
14–16, unchanged): running on a deployment target distinct from this
development machine (Docker/systemd/VPS), the Node.js 20.x line end-to-end,
and graceful behaviour when port 11555 is already occupied (round 2 saw a
raw `EADDRINUSE` crash). The round-4 failure mode is also worth knowing:
with the owner's previous `.env` (both API pools disabled) or with its keys
enabled only inside a clone copy, explicit API requests returned generic
HTTP 503 — a `HEALTHY` pool state alone does not prove the configured key
will be accepted.

## Warning: simulated mode looks ready (re-verified in round 3)

Driver mode alone does not prove a live reply. On `bc9d881`, with no
credential configured, every text-chat path still returns HTTP 200 without
any real provider behind it:

- Simulated driver: `/ready` says `ready`, `/health` reports
  `"driverMode":"simulated"`, and `auto` returned HTTP 200:

  ```
  model: auto
  reply: [Z.ai Web Chat · glm-5.3-flash · Sandbox Sim] Response for: "What is 17*3?"
  ```

- Playwright driver, no session: `/health` reported
  `"driverMode":"playwright"`, yet `auto` returned HTTP 200 with an empty
  reply (routed model `qwen-chat`), and an explicit `deepseek-chat` request
  returned HTTP 200 with a simulated reply
  (`[DeepSeek Web · deepseek-chat · Sandbox Sim] Response for: "What is 17*3?"`).
  The playwright chat path falls back to the simulated turn on generic
  errors (`SimulatedBrowserDriver` in `src/server/browserDriver.ts`, the
  `Sandbox Sim` reply), and an empty playwright
  result is likewise surfaced as a 200 — so neither a 200 status, nor driver
  mode, nor the absence of the `Sandbox Sim` marker on an `auto` route
  proves a live reply.

One part has improved since round 1: image generation no longer serves a
placeholder. Both round-3 modes returned HTTP 501
(`image_generation_not_supported`) for `auto` image requests, consistent with
the truthful-media fix in #10.

To verify a real reply: use a prepared `config.yaml` with at least one real
credential (checklist items 2 + 13), confirm `/health` reports
`"driverMode":"playwright"` for web providers, then request an explicit
model and check the reply is non-empty and carries no `Sandbox Sim` marker.
For an official API provider, request an explicit model using a configured
key.

## Secrets

- Git ignores `.env`, `config.yaml`, `data/` and `profiles/`.
- With `wmadapter-v2 serve`, the database is written to `data/` inside the
  checkout (the temporary clone in every round; deleted with it afterwards).
- Rounds 1–3 checked only whether `config.yaml` exists (by name) in the
  worktree and main checkout; no `.env`, token, cookie, database or profile
  was read, printed or copied, and no credential appears in this document.
  Round 4 differs only as described above: the existing `.env` was copied
  byte-for-byte into the disposable clone (values never read, printed,
  logged or committed), the clone copy's two `*_ENABLED` flags were flipped
  there and nowhere else, and the clone was deleted after the checks.
  Round 5: credentials were entered by the owner through the dashboard of
  the main checkout; the verifier never read, printed or needed them (the
  probes used the loopback bypass), and no credential appears in this
  document.
- With `WMADAPTER_PROVIDER_CONFIG_SOURCE=env` (the value in `.env.example`),
  empty variables clear stored provider credentials. Change it before
  copying the file over an existing setup.
