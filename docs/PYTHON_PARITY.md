# Python parity (WM-07)

The shared fixtures compare the Python checkout `arashashrafii/wmadapter` at
`447d7e3` with v2 based on `main` at `13862b5`, including the web dispatch cap
(#9), media capability boundaries (#10) and implicit conversation isolation
(#45). Both runners exercise gateway HTTP routes with mocked providers and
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

## Matched (14)

| Area | Cases |
| --- | --- |
| Conversation | `iso-explicit`, `iso-implicit`, `iso-prompt`, `resp-unknown` |
| Structured output | `so-valid`, `so-tools`, `so-badtype` |
| Jobs and idempotency | `idem-replay`, `idem-conflict`, `job-async`, `job-unknown` |
| Streaming | `sse-ok`, `sse-error`, `sse-usage` |

The explicit conversation fixture uses a stateful mock that retains transcripts
under the session identity received from the gateway. It checks that the second
conversation has a separate identity and cannot see the first transcript.
The prompt-only check is independent. The stream cases compare event order,
including `[DONE]`. The short simulated stream emits a usage event with
`usage: null` in both gateways.

## Implicit conversation isolation (#45)

When Chat Completions carries no explicit `conversation_id`, v2 resolves one
stable identity and forwards it to the provider session/tab layer
(`tabConversationId` → `InferOptions.conversationId`):

1. `conversation_id` (trimmed) — unchanged, highest precedence.
2. `user` — precedence unchanged; it now also reaches the tab layer instead
   of only the router identity, matching Python's single resolved
   `conversation_id = payload.conversation_id or payload.user`.
3. Implicit fallback — `auto:<sha256[:24]>` of the first non-empty user
   message, normalized as trim + collapse internal whitespace (identical to
   Python's `_fallback_conversation_id`). A client resending full history
   keeps the same identity every turn, so continuations reuse one tab.

**Collision semantics (explicit).** The fallback identity is a function of
the first user text only. Two unrelated requests whose first non-empty user
messages normalize to the same text — e.g. both opening with "hello" — map
to the same identity, the same tab, and therefore a shared provider-side
transcript. This is the intended reuse for full-history continuations and
the accepted collision for look-alike openings (the 96-bit digest itself
makes accidental hash collisions negligible; semantic collisions are the
real case). Clients that need strict separation must send `conversation_id`
(or `user`). A latest-message-only client (no history resend) gets a fresh
identity per new first message, i.e. no cross-request continuity — also as
in Python.

**Edge cases.** Title requests are answered locally and never dispatch to a
provider tab. System-only messages and empty/whitespace user messages have
no anchor: `fallbackConversationId` returns `null`, the router still gets a
random per-request `conversationId`, but no tab identity is forwarded, so
the request uses the driver's default page — minting a tab per such request
would orphan one page per request because v2 idle cleanup is per profile
session, not per tab. Empty leading user messages are skipped when deriving
the fallback. Tab ownership rules from #22 are unchanged: a tab belongs to
exactly one conversation identity on exactly one provider (pages are keyed
per provider profile session), and explicit-ID behavior is unaffected.
Mock coverage: `tests/implicit-conversation-isolation.test.ts`.

## Missing Python behavior in v2 (9)

| Case | Python | v2 |
| --- | --- | --- |
| `so-instruction` | Provider prompt asks for valid JSON | No JSON instruction in the captured prompt |
| `so-repair` | Repairs once and returns 200 | One submission and HTTP 503 |
| `so-invalid` | HTTP 502 after the repair | One submission and HTTP 503 |
| `idem-order` | Replays after a JSON key reorder | HTTP 409 |
| `idem-legacy` | One submission for two requests with the same key | Two submissions on `/v1/completions` |
| `job-failed-poll` | HTTP 429 when polling the rate-limited job | HTTP 500 |
| `err-rate` | HTTP 429 for the provider error | HTTP 503 |
| `err-timeout` | HTTP 504 | HTTP 503 |
| `err-crash` | HTTP 502 | HTTP 503. Both suppress the private error detail in this fixture. |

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
