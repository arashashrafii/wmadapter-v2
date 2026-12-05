# Python parity acceptance (mock fixtures)

This report compares contracts exercised by the Python v1 test suite with the v2 implementation using the shared `tests/fixtures/python-parity.json` fixture. It is local mock/test evidence only; it does not establish live provider parity. **No Python test was executed** in this run because the environment lacks `fastapi`. Python references below were inspected as source only; only the v2 half was executed.

| Area | Result | Evidence / limits |
|---|---|---|
| Conversation isolation | matched by source inspection; v2 fixture executed | Python `tests/test_responses_endpoint.py::test_explicit_conversation_is_preserved` was inspected but not run. The v2 router mock test executes both fixture conversations and asserts transcripts do not mix. |
| Structured output | matched by source inspection; v2 fixture executed | Python `tests/test_structured_output.py` was inspected but not run. The v2 fixture test executes schema/name/strict preservation and valid/invalid output validation. |
| Jobs / idempotency | matched by source inspection; v2 HTTP audit executed | Python `tests/test_http_contract.py` was inspected but not run. The v2 audit verifies 202, same-key/same-payload job reuse, and 409 on changed payload. |
| Streaming termination | matched by source inspection; v2 HTTP fixture executed | Python `tests/test_streaming_events.py` was inspected but not run. The v2 test reads the gateway response and asserts one final `[DONE]`; these related terminal guarantees are not byte-identical internal event models. |
| Provider errors | matched by source inspection; v2 HTTP fixture executed | Python `tests/test_http_contract.py` was inspected but not run. The v2 test injects a fake provider 429 and asserts actual HTTP status and error envelope. |
| Client-specific plugins | intentionally excluded | No OpenClaw/OpenCode plugin or custom client integration is added; both use the standard OpenAI-compatible API. |
| Live provider behavior | intentionally excluded | Neither this fixture nor the mock tests establish live parity. |
| Exact legacy streaming wire format, persistence/restart, provider-specific edge errors | missing | Not covered by this focused shared fixture; follow-up acceptance coverage may compare these separately. |

**Python execution:** none. **Python source inspection:** `/home/arash/projects/wmadapter/tests/test_openai_compatibility.py`, `test_structured_output.py`, `test_http_contract.py`, `test_responses_endpoint.py`, `test_streaming_events.py`, plus implementation contracts referenced by those tests. **Not verified:** running the Python suite and feeding the same JSON fixture directly into both implementations. The Python suite could not be executed because `fastapi` is not installed. No files in the legacy checkout were modified.
