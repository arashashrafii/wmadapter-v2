# Web Model Adapter

Web Model Adapter is a local OpenAI-compatible gateway for browser-backed AI
providers. It exposes authenticated DeepSeek Web and Qwen Web sessions to
OpenClaw, OpenCode, and other compatible clients. It does not use provider API
keys or the paid DeepSeek API.

## Quick start

```bash
git clone https://github.com/arashashrafii/wmadapter.git
cd wmadapter
python3 -m venv .venv
source .venv/bin/activate
pip install -e .
```

On first run, WM Adapter creates `config.yaml` with default settings and
owner-only permissions. The installer creates it during installation and
preserves it on reinstall; you do not need to copy or edit a config file for
the default setup.

Install Google Chrome and Xvfb on Linux if needed. WMAdapter uses the system
Chrome binary and isolated persistent browser profiles.

Start the product server:

```bash
wmadapter --config config.yaml
```

The product API is `http://127.0.0.1:11555/v1`.

## Provider authentication and discovery

Provider availability is determined by the live browser session. You do not
need to enable a provider, add it to an allowlist, or select a default provider
before using it:

```bash
wmadapter --config config.yaml token qwen --key qwen_access_token_state
wmadapter --config config.yaml token deepseek
wmadapter --config config.yaml doctor
```

Restart the matching server after setting a token. Saving credentials does not
prove authentication; token-only restoration remains pending live verification.

`/ready` reports each provider independently. `/v1/models` advertises only
models belonging to providers whose browser session is currently ready. The
configured model catalog is a declaration of known IDs, not proof of login.

See [Provider discovery and readiness](docs/PROVIDER_DISCOVERY.md).

## Client endpoints

Every supported agent receives its OpenAI-compatible endpoint from the same
config that runs the server. Pass a provider to configure only that provider's
models, or omit it to write **every** provider and model in one step:

```bash
wmadapter --config config.yaml run openclaw qwen   # only the qwen models
wmadapter --config config.yaml run openclaw        # every provider and model
```

Supported agents: `opencode`, `openclaw`, `dsh` (DeepSeek Harness), `pi`,
`omp`, and `hermes`. Every command preserves existing client settings and
accepts `--config` for an alternate destination. The endpoint is derived from
`server.host` and `server.port`, so the test config consistently yields
`http://127.0.0.1:11556/v1`.

## OpenClaw

Generate OpenClaw configuration from the same config used to run the server:

```bash
wmadapter --config config.yaml run openclaw qwen
openclaw gateway restart
```

The endpoint is derived from `server.host` and `server.port`. For the isolated
test environment:

```bash
wmadapter --config config.test.yaml run openclaw qwen
```

The test endpoint is `http://127.0.0.1:11556/v1`. Do not mix product and test
endpoints or browser profiles.

Common Qwen model IDs are:

```text
wmadapter/qwen-chat
wmadapter/qwen3.7-plus
wmadapter/qwen3.8-max
wmadapter/qwen3.8-omni-flash
wmadapter/qwen-image-3.0
```

`qwen-image-3.0` is the Qwen Image 3 generation model. It uses the same
`POST /v1/images` endpoint as `qwen-chat` and additionally accepts a normalized
`size`/`aspect_ratio` parameter. It stays unadvertised as image-capable until
it is listed in `qwen.image_generation_verified_models`. See
[Qwen Image 3 contract](docs/QWEN_IMAGE_CONTRACT.md).

Verify the model is live before testing OpenClaw:

```bash
curl http://127.0.0.1:11555/health
curl http://127.0.0.1:11555/ready
curl http://127.0.0.1:11555/v1/models
```

The requested model must appear in `/v1/models`; a model listed only in
`openclaw.json` is not enough.

If OpenClaw reports a provider error, inspect `/ready` for the requested
provider's `ready`, `state`, and `watcher_running` fields. `/health` only
confirms that the HTTP server is running. DeepSeek startup verification keeps
the same authentication probe across consecutive observations and allows a
short warm-up after browser handoff; the first observation alone is pending.

`openclaw resume --handoff ...` requires an interactive terminal. A successful
resume restores session history; errors displayed from that history are not
evidence of a new failed run. For desktop browser workflows, run long-lived
Chrome processes through the desktop service manager rather than backgrounding
them inside an agent shell command, whose process cleanup may terminate them.

## DeepSeek Harness, Pi, OMP, and Hermes

The same provider/model catalog can be added to DeepSeek Harness (`dsh`), Pi,
OMP, or Hermes Agent. All commands preserve existing client settings and accept
`--config` for an alternate destination:

```bash
wmadapter --config config.yaml run dsh qwen
wmadapter --config config.yaml run pi qwen
wmadapter --config config.yaml run omp qwen
wmadapter --config config.yaml run hermes qwen
```

Omit the provider to write every provider's models instead, which is the
recommended one-shot setup:

```bash
wmadapter --config config.yaml run pi
wmadapter --config config.yaml run omp
wmadapter --config config.yaml run hermes
```

By default, DSH writes `$DSH_HOME/profiles/web/cordis.patch.yml` (or
`~/.dsh/profiles/web/cordis.patch.yml`), Pi writes `~/.pi/agent/models.json`,
and OMP writes `~/.omp/agent/models.json`. Pi and OMP share the same
`openai-completions` provider schema, so OMP additionally records default model
roles in `~/.omp/agent/config.yml` (next to `models.json`); that file is only
written where a model role is still unset, so an existing choice is preserved.

Hermes reads `$HERMES_HOME/config.yaml` (or `~/.hermes/config.yaml`). It merges
two changes: one named custom endpoint per provider under a top-level
`providers:` mapping, and an active `model:` block with `provider: custom`,
`base_url`, and a default model drawn from the first selected provider. Because
Hermes probes `{base_url}/models`, it also discovers the live catalog on its own.
Switch models in a session with `/model custom:<name>:<model>`, for example
`/model custom:wmadapter-qwen:qwen-chat`.

All four clients point at WM Adapter's OpenAI-compatible `/v1` endpoint and
receive the configured model IDs of every selected provider.

## Test environment

```bash
npm run start:test
wmadapter --config config.test.yaml token qwen --key qwen_access_token_state
wmadapter --config config.test.yaml doctor
curl http://127.0.0.1:11556/v1/models
```

The test environment uses port `11556`, separate profiles, and separate logs.
Never use the product configuration or profile for automated tests.

## API surface

- `GET /health`
- `GET /ready`
- `GET /v1/models`
- `POST /v1/chat/completions`
- `POST /v1/completions` (supported legacy subset)
- `POST /v1/responses` (non-streaming text subset)
- `POST /v1/images` for verified Qwen image generation. `qwen-chat` uses the
  original Create Image flow; `qwen-image-3.0` additionally accepts a
  normalized `size` or `aspect_ratio` and returns one validated base64 artifact.
- `POST /v1/images/generations` serves the same handler at the canonical OpenAI
  Images path, so OpenAI-SDK clients (OpenClaw's `image_generate` tool, Pi,
  compatible agents) use the gateway with no client-side plugin.

Unsupported capabilities return explicit errors. Streaming is buffered because
the upstream web providers do not expose native token streaming.

### Long-running requests

Browser-backed providers can take several minutes while rendering a large
answer or building files. Streaming chat requests stay alive with heartbeat
chunks and do not use a shorter gateway timeout than the provider adapter. If
a client has its own shorter HTTP timeout, send `X-WMAdapter-Async: true` and
an `Idempotency-Key`:

```http
POST /v1/chat/completions
X-WMAdapter-Async: true
Idempotency-Key: website-build-42
```

The gateway returns `202` with a request ID and `poll_url` while the provider
continues in the background. Poll that URL, or repeat the same request with
the same idempotency key, to observe the existing work without submitting the
browser action twice. Completed jobs are retained for the configured
`server.async_job_retention_ms` period.

`limits.context_budget_chars` defaults to `null`: the gateway does not impose
an unverified character limit or compact agent history by default. Existing
configurations with `24000` retain that limit; set it to `null` to disable it.
The upstream web provider still enforces its own limits.

Provider requests use one bounded in-memory FIFO queue per provider. The
default `providers.queue_capacity: 32` limits pending work and
`providers.queue_wait_timeout_ms: 30000` limits time waiting for the provider
slot. A full queue returns HTTP 429 with `Retry-After`; a queue wait timeout
returns HTTP 504. DeepSeek and Qwen have independent queues. A tool-call
response releases the slot before the client runs the tool, so the next
tool-result request is a new queued inference. Queued work and completed-job
retention do not survive a process restart; run one gateway process per shared
browser profile because the scheduler does not coordinate multiple workers.

## CLI reference

```bash
wmadapter --config config.yaml check ready
wmadapter --config config.yaml check ready qwen
wmadapter test deepseek              # prompt for a message
wmadapter test qwen "Say hello"      # send a message directly
wmadapter --config config.yaml doctor
wmadapter --config config.yaml service restart
wmadapter --config config.yaml run opencode qwen
wmadapter --config config.yaml run openclaw qwen
wmadapter --config config.yaml run dsh qwen
wmadapter --config config.yaml run pi qwen
wmadapter --config config.yaml run omp qwen
wmadapter --config config.yaml run hermes qwen
wmadapter --config config.yaml run opencode          # every provider and model
wmadapter --config config.yaml run omp               # every provider and model
wmadapter --config config.yaml run hermes            # every provider and model
```

Use `token <provider>` to save session credentials, `provider list` to see
configured profiles, and `provider default <provider>` for requests that omit
a model. Discovery follows live readiness. The ineffective `provider enable`
and `provider disable` commands have been removed.

`doctor` provides detailed diagnostics; `check ready [provider]` is a terse
readiness check with an exit status. Restart the installed system service with
`service restart`. The duplicate `doctor --fix` and bare `check` forms have
been removed, as has the interactive browser `login` command and its flags.
For a manually launched test server, stop and restart that test process instead
of using the system service restart command.

Set a proxy when required:

```bash
wmadapter proxy add qwen http://localhost:8080
wmadapter proxy list
wmadapter proxy remove qwen
```

## Security and limitations

Chat transport uses the isolated browser profile. Token setup temporarily
stores a pending credential file with owner-only permissions until the browser
applies it to persistent local storage. Do not commit
`config.yaml`, profiles, logs, or credentials.

The adapters depend on live provider websites, DOM structure, account access,
CAPTCHA state, quotas, and regional availability. CAPTCHA and interactive
authentication remain user-driven.

More detail: [Architecture](docs/ARCHITECTURE.md), [Security](docs/SECURITY.md),
[Maintenance](docs/MAINTENANCE.md), and [Provider discovery](docs/PROVIDER_DISCOVERY.md).

## Development

```bash
.venv/bin/pytest -q
```

Use `config.test.yaml` for manual service checks. Do not run the product server
as part of automated tests.

### Set a token from your browser

Use `wmadapter token qwen` or `wmadapter token deepseek`. Each command prints a numbered guide for its own website (DevTools, origin,
key and complete value). `wmadapter token --help` shows both guides. The command explains
where to copy the value and reads it at an interactive terminal, displaying
stars. No token argument is accepted. Modern Qwen storage is the default: use
`wmadapter token qwen` (or explicitly `--key qwen_access_token_state`) and paste the complete
JSON value from that local-storage entry. For DeepSeek paste the complete
`userToken` local-storage value. A cookie value is not interchangeable with
these local-storage values.

For isolated testing:

```bash
.venv/bin/wmadapter --config config.test.yaml token qwen --key qwen_access_token_state
.venv/bin/wmadapter --config config.test.yaml token deepseek
```

Token setup automatically restarts the installed product service when using its
`config.yaml`. For a manually launched test gateway, restart only the test
server (`npm run start:test`) after entering tokens.
The pending token is stored with owner-only permissions, applied once to the
managed persistent browser profile at its next launch, then the pending file
is deleted. Later navigations retain provider-refreshed storage. Setting a
token does not prove authentication; check readiness and make a test request.
Neither provider's token-only restoration is live-verified. Some sessions may
also require companion storage or HttpOnly cookies; this command imports only
the selected local-storage value. Browser chat transport remains in use.

For the legacy Qwen `token` entry use `wmadapter token qwen --key token`.
