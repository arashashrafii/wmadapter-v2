# Python parity acceptance (mock fixtures)

This report compares contracts exercised by the Python v1 test suite with the v2 implementation using the shared `tests/fixtures/python-parity.json` fixture. It is local mock/test evidence only; it does not establish live provider parity.

| Area | Result | Evidence / limits |
|---|---|---|
| Conversation isolation | matched | v2 passes separate conversation IDs through independent mock submissions; transcripts contain only their respective fixture message. Python `tests/test_responses_endpoint.py::test_explicit_conversation_is_preserved`; v2 router acceptance test. |
| Structured output | matched | Both preserve schema/name/strict metadata and validate a valid object while rejecting missing required fields. Python `tests/test_structured_output.py`; v2 shared-fixture acceptance test. |
| Jobs / idempotency | matched | v2 HTTP audit verifies 202, same-key/same-payload job reuse, and 409 on same key with changed payload. Legacy Python issue contract is covered in `tests/test_http_contract.py`; behavior is protocol-level. |
| Streaming termination | matched | v2 SSE ends with exactly one `[DONE]`; Python `tests/test_streaming_events.py` verifies one terminal finish event. These are related terminal guarantees, not byte-identical internal event models. |
| Provider errors | matched | HTTP 429 maps to the standard `rate_limit_error` envelope in v2; Python `tests/test_http_contract.py` covers explicit provider errors. Only the shared mocked status/message is asserted. |
| Client-specific plugins | intentionally excluded | No OpenClaw/OpenCode plugin or custom client integration is added; both use the standard OpenAI-compatible API. |
| Live provider behavior | intentionally excluded | Neither this fixture nor the mock tests establish live parity. |
| Exact legacy streaming wire format, persistence/restart, provider-specific edge errors | missing | Not covered by this focused shared fixture; follow-up acceptance coverage may compare these separately. |

Legacy Python source/tests inspected: `/home/arash/projects/wmadapter/tests/test_openai_compatibility.py`, `test_structured_output.py`, `test_http_contract.py`, `test_responses_endpoint.py`, and `test_streaming_events.py`. The Python suite could not be executed in this environment because `fastapi` is not installed. No files in the legacy checkout were modified.
