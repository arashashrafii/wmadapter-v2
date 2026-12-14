"""Run tests/fixtures/parity/cases.json against the Python WMAdapter gateway.

Usage (in an environment with the Python package and its test extras):
    python scripts/parity/run_python.py            # compare with expected.json
    python scripts/parity/run_python.py --update   # rewrite expected.json
The provider is faked in process; no browser or live account is used.
"""
import asyncio
import json
import logging
import os
import pathlib
import sys
import tempfile
import time

from fastapi.testclient import TestClient

from wmadapter.providers.base import ChatProvider
from wmadapter.providers.contract import ModelCapabilities, ProviderResult
from wmadapter.providers.errors import ProviderRateLimitError
from wmadapter.providers.router import ProviderRouter

FIXTURES = pathlib.Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "parity"
SECRET = "INTERNAL-DETAIL"


class FakeProvider(ChatProvider):
    name = "deepseek"
    model_ids = ("deepseek-chat",)
    capabilities = ModelCapabilities()

    def __init__(self, replies):
        self.replies, self.prompts, self.sessions = list(replies), [], []
        self.transcripts = {}

    async def start(self):
        pass

    async def stop(self):
        pass

    async def status(self):
        return {"ready": True}

    async def _next(self, prompt, conversation_id):
        self.prompts.append(prompt)
        self.sessions.append(str(conversation_id))
        self.transcripts.setdefault(str(conversation_id), []).append(prompt)
        reply = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
        await asyncio.sleep(reply.get("delayMs", 0) / 1000)
        error = reply.get("error")
        if error == "rate_limit":
            raise ProviderRateLimitError(SECRET)
        if error == "timeout":
            raise TimeoutError(SECRET)
        if error:
            raise RuntimeError(SECRET)
        return reply["content"]

    async def infer(self, request):
        text = json.dumps([m.content for m in request.chat.messages]) + (request.system_prompt or "")
        return ProviderResult(content=await self._next(text, request.conversation_id))

    async def complete(self, prompt, conversation_id=None):
        return await self._next(prompt, conversation_id)


def sse_events(text):
    events = []
    for line in text.splitlines():
        if not line.startswith("data:"):
            continue
        data = line[5:].strip()
        if data == "[DONE]":
            events.append("done")
            continue
        body = json.loads(data)
        if "error" in body:
            events.append("error")
        elif not body["choices"]:
            events.append("usage:object" if isinstance(body.get("usage"), dict) else "usage:null")
        else:
            choice = body["choices"][0]
            if choice["delta"].get("content"):
                events.append("content:" + choice["delta"]["content"])
            if choice["finish_reason"]:
                events.append("finish:" + choice["finish_reason"])
    return events


def run(case, main):
    provider = FakeProvider(case["replies"])
    main.router = ProviderRouter({"deepseek": provider}, "deepseek")
    steps, ids = [], []
    with TestClient(main.app) as client:
        for step in case["steps"]:
            time.sleep(step.get("delayMs", 0) / 1000)
            path = step["path"].replace("{id}", (ids[0] or "") if ids else "")
            response = client.request(step.get("method", "POST"), path, headers=step["headers"],
                                      json=step.get("body"))
            seen = {"status": response.status_code}
            if "text/event-stream" in response.headers.get("content-type", ""):
                seen["events"] = sse_events(response.text)
            else:
                body = response.json()
                ids.append(body.get("id"))
                if "errorCode" in case["observe"] and isinstance(body.get("error"), dict):
                    seen["errorCode"] = body["error"].get("code")
                if "retryAfter" in case["observe"]:
                    retry_after = response.headers.get("retry-after", "")
                    seen["retryAfter"] = retry_after.isdecimal() and int(retry_after) > 0
                if response.status_code == 200 and body.get("choices"):
                    choice = body["choices"][0]
                    seen["content"] = choice.get("text") or (choice.get("message") or {}).get("content")
            steps.append(seen)
            raw = response.text
    observed = {"steps": steps}
    for key in case["observe"]:
        if key == "calls":
            observed[key] = len(provider.prompts)
        elif key == "sessions":
            observed[key] = len(set(provider.sessions))
        elif key == "sameId":
            observed[key] = len(set(ids)) == 1
        elif key == "asksJson":
            observed[key] = "valid JSON" in provider.prompts[0]
        elif key == "leak":
            observed[key] = SECRET in raw if case["id"] == "err-crash" else "SECRET-ALPHA" in provider.prompts[-1]
        elif key == "transcriptLeak":
            observed[key] = any("SECRET-ALPHA" in prompt for prompt in provider.transcripts[provider.sessions[-1]])
    return observed


if __name__ == "__main__":
    logging.disable(logging.CRITICAL)
    cases = json.loads((FIXTURES / "cases.json").read_text())
    with tempfile.TemporaryDirectory(prefix="wmadapter-python-parity-") as root:
        os.environ["WMADAPTER_DATA_DIR"] = root
        os.environ["WMADAPTER_CONFIG"] = str(pathlib.Path(root) / "config.yaml")
        from wmadapter import main

        results = {case["id"]: run(case, main) for case in cases}
    target = FIXTURES / "expected.json"
    if "--update" in sys.argv:
        target.write_text(json.dumps(results, indent=1) + "\n")
        print(f"wrote {len(results)} cases")
    else:
        expected = json.loads(target.read_text())
        bad = sorted(key for key in expected.keys() | results.keys() if expected.get(key) != results.get(key))
        print(f"{len(expected) - len(bad)}/{len(expected)} match", *bad)
        sys.exit(1 if bad else 0)
