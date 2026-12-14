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

Model discovery shares the per-profile operation queue with chat and other
browser work, so discovery on a profile waits until the operation ahead of it
releases ownership. When an eligible warm session exists (matching config,
open ready page, no active conversation tabs), discovery reads that page in
place — it neither closes the context nor navigates the active page. A failed
discovery releases the profile queue slot, so a later retry can run. Login
walls and browser/evaluation failures are reported as errors (`409` for a
login wall, `502` otherwise) instead of being presented as a discovered
catalog.

Every discovery response carries an `observation` field describing where the
returned catalog came from: `live` when every model was observed during this
run, `live+default` when live observations were merged with the configured
default catalog, `cached` when no live observation was made and the
persisted catalog contains at least one previously observed model and was
returned instead, and `default` when only the configured catalog was available. Only live observations stamp a model
row as `discovered` with a `lastDiscoveredAt` timestamp; cached and default
rows stay `builtin` with a `null` timestamp unless they were genuinely
observed.
