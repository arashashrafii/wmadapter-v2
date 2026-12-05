# Provider discovery and readiness

## Principle

Authentication state is the source of truth for runtime availability. A
provider is usable when its isolated browser session passes its readiness
probe. Static configuration describes known provider and model IDs; it does
not activate a provider.

## Runtime behavior

WMAdapter probes every configured provider at startup. A failed login for one
provider is recorded in `/ready` and does not prevent another ready provider
from serving requests.

`GET /ready` reports the overall gateway state and each provider's ready state,
including stable reason codes for login, challenge, startup, and probe failures.

`GET /v1/models` reports models of ready providers only. The endpoint is a
runtime availability contract, not a static configuration dump.

## Model routing

Requests with a model ID are resolved against all configured providers. The
provider readiness is checked immediately before inference. An unknown model
returns `404`; a known model whose provider is not ready returns `503` with
`provider_not_ready`.

The `providers.enabled`, `providers.enabled_models`, and `providers.default`
fields remain accepted for old YAML files, but are not required for discovery
or explicit model routing. A default is only a fallback for clients that omit
a model; OpenAI-compatible clients should send a model ID explicitly.

## Product and test isolation

Product uses port `11555` and its configured profiles. Test uses port `11556`
and the profiles declared by `config.test.yaml`.

## Diagnostics versus discovery

The model endpoint should stay small and stable for clients. Use `/ready`,
`check ready`, and `doctor` for authentication, browser, and provider diagnostics.

Admin model discovery reports whether its catalog came from a live browser
observation, a previously cached catalog, or configured defaults. Discovery
shares browser profile ownership with chat; when a warm chat page exists it is
read in place and is never navigated. Login and browser discovery failures are
reported to the admin caller instead of being presented as a live catalog.

The admin runtime settings include **Web submissions per provider / rolling
minute** (1–600, default 12). The cap applies at browser dispatch time, counts
repair submissions, and returns HTTP 429 with `Retry-After` when capacity is
exhausted. Cancelled jobs that have not dispatched do not consume capacity;
API-key providers use their own provider limits.
