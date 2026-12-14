# Python parity (WM-07)

The shared fixtures compare the Python checkout `arashashrafii/wmadapter` at
`447d7e3` with v2 based on `main` at `e4d8c68`, including the web dispatch cap
(#9), media capability boundaries (#10) and the error/idempotency alignment
(#43). Both runners exercise gateway HTTP routes with mocked providers and
temporary state. Live provider behavior remains unverified.

## Run

From the v2 checkout:

```bash
node --import tsx --test tests/python-parity.test.ts
PYTHONPATH=/path/to/wmadapter/src python scripts/parity/run_python.py
```

Use a Python environment with the reference project's runtime and test
dependencies installed. Start with a clean checkout of the reference commit.
`cases.json` specifies the shared requests and observations. `expected.json`
records Python responses. `gaps.json` records the observed v2 results for
differing cases. CI asserts these results and fails on an unexpected change,
including a resolved difference. Re-run both adapters before updating a
fixture or removing a resolved entry. `PARITY_PRINT=1` prints v2 observations.

## Matched (19)

| Area | Cases |
| --- | --- |
| Conversation | `iso-explicit`, `iso-prompt`, `resp-unknown` |
| Structured output | `so-valid`, `so-tools`, `so-badtype` |
| Jobs and idempotency | `idem-replay`, `idem-conflict`, `idem-order`, `idem-legacy`, `job-async`, `job-failed-poll`, `job-unknown` |
| Streaming | `sse-ok`, `sse-error`, `sse-usage` |
| Errors | `err-rate`, `err-timeout`, `err-crash` |

The explicit conversation fixture uses a stateful mock that retains transcripts
under the session identity received from the gateway. It checks that the second
conversation has a separate identity and cannot see the first transcript.
The prompt-only check is independent. The stream cases compare event order,
including `[DONE]`. The short simulated stream emits a usage event with
`usage: null` in both gateways.

## Missing Python behavior in v2 (4)

| Case | Python | v2 |
| --- | --- | --- |
| `iso-implicit` | Two inferred provider session IDs from distinct first messages | One default provider session when Chat Completions has no explicit `conversation_id` |
| `so-instruction` | Provider prompt asks for valid JSON | No JSON instruction in the captured prompt |
| `so-repair` | Repairs once and returns 200 | One submission and HTTP 502 |
| `so-invalid` | HTTP 502 after the repair | One submission and HTTP 502 |

Provider failures now share the Python HTTP contract (#43): rate limits return
429 (with `Retry-After` when the provider reports a delay), timeouts 504,
unexpected failures 502 with internal detail suppressed, polling a failed job
replays that mapping, `Idempotency-Key` is honoured on `/v1/completions`, and
the idempotency fingerprint is canonical so JSON key order does not matter
while a genuinely different payload under the same key still returns 409.

## Intentional exclusions and behavior differences

- `web-dispatch-cap` exercises the v2-only configured limit (#9). v2 submits
  once and returns 429 with `Retry-After` on the second request. The Python
  fixture sends both requests with its ordinary configuration.
- `media-boundaries` exercises WM-06 (#10). Both return 501 without dispatching
  to the provider for the four requests. The image generation error is
  `image_generation_unverified` in Python and
  `image_generation_not_supported` in v2. Image edit, video generation and
  video content error codes match. See [Media support](MEDIA_SUPPORT.md) for
  the wider contract differences.
- Client-specific plugins, context budgets, conversation aliases and
  client-header behavior are outside this comparison. Clients use the
  standard OpenAI-compatible routes.

## Fixture scope

This suite runs the shared `tests/fixtures/parity/cases.json` against both
gateways. It does not replay Python's `openai_compatibility.json` or
`qwen_multimodal_workflows.json`. Cancellation, job expiry, streaming watchdogs,
tool-call payloads, full media discovery and live media generation remain
outside the shared fixtures.
