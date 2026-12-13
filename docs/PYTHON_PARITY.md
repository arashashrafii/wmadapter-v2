# Python parity (WM-07)

Compared: `arashashrafii/wmadapter` at `447d7e3` (GitHub copy, not a local
checkout) with v2 `main` at `d67808e`. Both gateways ran with a faked provider.
**These are mock results. Nothing here was verified against a live provider.**

## Run

```bash
node --import tsx --test tests/python-parity.test.ts   # v2
python scripts/parity/run_python.py                    # Python environment
```

`tests/fixtures/parity/cases.json` holds the shared requests, `expected.json`
the Python results, and `gaps.json` the known v2 differences (run as `todo`,
so they do not fail CI). Remove a `gaps.json` entry when you fix it.

## Matched (12)

| Area | Cases |
| --- | --- |
| Conversation | no text leaks between prompts; unknown `previous_response_id` returns 400 |
| Structured output | valid output; rejected with tools; unsupported format |
| Jobs | replay with the same key; conflicting body returns 409; async poll; unknown job |
| Streaming | success ends with `[DONE]`; failure sends an error then `[DONE]`; `include_usage` |

Streaming matches on event order only. Error `type` and `code` values were not compared.

## Missing (11)

| Case | Python | v2 |
| --- | --- | --- |
| `iso-explicit`, `iso-implicit` | a session per conversation | one session for all |
| `so-instruction` | prompt asks for JSON | no JSON instruction |
| `so-repair` | one repair, then 200 | 503 |
| `so-invalid` | 502 | 503 |
| `idem-order` | replays | 409 |
| `idem-legacy` | submits once | submits twice |
| `job-failed-poll` (rate limit) | 429 | 500 |
| `err-rate` | 429 | 503 |
| `err-timeout` | 504 | 503 |
| `err-crash` | 502 | 503 |

**Isolation is the most serious gap.** `BrowserDriver.infer` has no conversation
argument, and `PlaywrightDriver` keeps one warm page per provider profile and
stays in its current chat. The provider can therefore see an earlier
conversation's history. A fix must work with #22 (one tab per provider), for
example by opening or restoring the right chat inside that tab.

## Intentionally excluded

Not tested, because v2 removed client-specific scope (see `CHANGELOG.md`) and
this issue asks for the standard OpenAI-compatible endpoint only:

- OpenClaw plugin, context budgets and conversation alias binding.
- OpenClaw behaviour keyed on client headers.

## Not covered

Cancellation, job expiry, streaming watchdog timeout, tool-call contracts and
media endpoints, the `/v1/opencode/chat/completions` route and OpenCode header
behaviour. The Python files `tests/fixtures/openai_compatibility.json` and
`qwen_multimodal_workflows.json` were not replayed.
