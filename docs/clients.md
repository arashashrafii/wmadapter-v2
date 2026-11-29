# Client Integration & SDK Guide

WMAdapter v2 exposes an OpenAI-compatible API at `http://<your-host>:3000/v1` (or `https://your-domain.com/v1` behind TLS). You can copy pre-filled configurations with your live Gateway Bearer Key directly from the **Clients & Snippets** tab in the Control Plane UI.

---

## 1. Authentication & Request Headers

Pass your Gateway API Key (`wm_live_...`) in the standard `Authorization` header:

```text
Authorization: Bearer <YOUR_WMADAPTER_GATEWAY_KEY>
```

> **Localhost Convenience:** Direct requests originating from `127.0.0.1` or `::1` without an `X-Forwarded-For` header are permitted without a Bearer key while `settings.allowLocalhostBypass` is `true` (default). Disable this in **Logs & Settings** if sharing a local machine.

### Optional Control Headers

| Header | Values / Format | Effect |
| --- | --- | --- |
| `X-WMAdapter-Task` | `coding` \| `reasoning` \| `research` \| `fast` \| `vision` \| `image_gen` | Bypasses heuristic classification and forces routing into the specified category bucket. |
| `X-WMAdapter-Client` | `opencode`, `openclaw`, `dsh`, `hermes`, `pi`, `omp` | Overrides `User-Agent` detection for per-client context budget compaction. |
| `X-WMAdapter-Async` | `1` \| `true` \| `yes` | Returns `202 Accepted` immediately with `id` and `poll_url` (`GET /v1/jobs/:request_id`). |
| `Idempotency-Key` / `X-WMAdapter-Request-Key` | Any unique string | Deduplicates retries safely (`409` on payload mismatch). |
| `X-WMAdapter-Simulate-Challenge` | `true` | Forces a mid-stream Captcha pause to test `/challenge/:token` SSE Stream-Hold recovery. |

---

## 2. Virtual Auto Models & Recommended Targets

Query `GET /v1/models` to see all active auto aliases, enabled combos, and discovered models:

- **`auto/smart`** — Zero-latency `<1 ms` classification into `coding`, `reasoning`, `research`, `fast`, `vision`, or `image_gen`.
- **`auto/coding`**, **`auto/reasoning`**, **`auto/research`**, **`auto/fast`**, **`auto/vision`**, **`auto/image_gen`** — Direct category pool routing.
- **`auto/coding-free`** — Built-in combo prioritizing `gemini-4-hydrogen` (`tos: safe`) with automatic fallback to `deepseek-chat` and `qwen3.8-max`.
- **`coding/safe-api`** — Strictly `tos: safe` combo (`gemini-4-hydrogen` -> `gemini-3.8-flash`), never touches browser providers.
- **`coding/balanced`** — Balanced coding chain across `gemini-4-hydrogen`, `glm-4.7-flash` (`tos: safe`), and `deepseek-chat`.
- **`reasoning/deep`** — Deep reasoning chain across `gemini-4-hydrogen`, `deepseek-reasoner`, and `qwen3.8-max`.

---

## 3. Coding Agent Configurations

Replace `<API_BASE>` (e.g., `http://127.0.0.1:3000/v1`) and `<GATEWAY_KEY>` (from **Clients & Snippets** or **Logs & Settings**).

### OpenCode (`~/.config/opencode/opencode.json`)

```bash
OPENAI_BASE_URL=<API_BASE> OPENAI_API_KEY=<GATEWAY_KEY> opencode
```

```json
{
  "provider": {
    "wmadapter": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "WMAdapter v2",
      "options": {
        "baseURL": "<API_BASE>",
        "apiKey": "<GATEWAY_KEY>"
      },
      "models": {
        "auto/coding-free": { "name": "Auto Coding Free (Combo)" },
        "gemini-4-hydrogen": { "name": "Gemini 4 Hydrogen (Free Pool)" },
        "deepseek-chat": { "name": "DeepSeek Web" }
      }
    }
  }
}
```

### OpenClaw (`~/.openclaw/openclaw.json`)

```bash
OPENAI_BASE_URL=<API_BASE> OPENAI_API_KEY=<GATEWAY_KEY> openclaw --model auto/coding-free
```

```json
{
  "models": {
    "providers": {
      "wmadapter": {
        "baseUrl": "<API_BASE>",
        "apiKey": "<GATEWAY_KEY>",
        "api": "openai-completions",
        "models": [
          { "id": "auto/coding-free", "name": "Auto Coding Free" },
          { "id": "qwen3.8-max", "name": "Qwen 3.8 Max Web" }
        ]
      }
    }
  }
}
```

### DeepSeek Harness — `dsh` (`~/.config/dsh/config.yaml`)

```bash
DSH_BASE_URL=<API_BASE> DSH_API_KEY=<GATEWAY_KEY> dsh --model deepseek-chat
```

```yaml
provider: openai_compatible
base_url: <API_BASE>
api_key: <GATEWAY_KEY>
default_model: auto/coding-free
stream: true
idempotency_header: Idempotency-Key
```

### Hermes (`~/.hermes/providers.yaml`)

```bash
hermes --openai-base-url <API_BASE> --openai-api-key <GATEWAY_KEY> --model coding/balanced
```

```yaml
wmadapter:
  type: openai
  base_url: <API_BASE>
  api_key: <GATEWAY_KEY>
  model: coding/balanced
```

### Pi (`~/.pi/agent/models.json`)

```bash
PI_OPENAI_BASE_URL=<API_BASE> OPENAI_API_KEY=<GATEWAY_KEY> pi --model qwen3.8-max
```

```json
{
  "providers": {
    "wmadapter": {
      "baseUrl": "<API_BASE>",
      "apiKey": "<GATEWAY_KEY>",
      "models": ["auto/coding-free", "qwen3.8-max", "qwen-image-3.0"]
    }
  }
}
```

### OMP (`~/.omp/config.toml`)

```bash
omp connect --endpoint <API_BASE> --api-key <GATEWAY_KEY> --model reasoning/deep
```

```toml
[gateway]
base_url = "<API_BASE>"
api_key = "<GATEWAY_KEY>"
model = "reasoning/deep"
timeout_ms = 180000
```

---

## 4. Standard OpenAI SDKs & `curl`

### Python (`openai` SDK)

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:3000/v1",
    api_key="<GATEWAY_KEY>",
    timeout=240.0,  # Allow time for human-in-the-loop challenge auto-resume
)

stream = client.chat.completions.create(
    model="auto/smart",
    messages=[{"role": "user", "content": "Refactor src/server/routerV2.ts for clarity."}],
    stream=True,
)
for chunk in stream:
    if chunk.choices and chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="", flush=True)
```

### JavaScript / TypeScript (`openai` SDK)

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "http://127.0.0.1:3000/v1",
  apiKey: process.env.WMADAPTER_API_KEY!,
  timeout: 240_000,
});

const resp = await client.chat.completions.create({
  model: "auto/research",
  messages: [{ role: "user", "content": "Summarize recent TypeScript 5.8 features." }],
});
console.log(resp.choices[0]?.message.content);
```

### Asynchronous Job Mode (`X-WMAdapter-Async`)

Ideal for slow browser reasoning models or restrictive HTTP proxies:

```bash
# 1. Enqueue asynchronously
JOB=$(curl -sS -X POST http://127.0.0.1:3000/v1/chat/completions \
  -H "Authorization: Bearer <GATEWAY_KEY>" \
  -H "Content-Type: application/json" \
  -H "X-WMAdapter-Async: true" \
  -H "Idempotency-Key: task-001" \
  -d '{"model":"auto/coding-free","messages":[{"role":"user","content":"Review auth.ts"}]}')

echo "$JOB"
# Returns 202: {"id":"chatcmpl-...","status":"queued","poll_url":"http://.../v1/jobs/chatcmpl-..."}

# 2. Poll until completed
curl -sS -H "Authorization: Bearer <GATEWAY_KEY>" "http://127.0.0.1:3000/v1/jobs/<JOB_ID>"
```

### Image Generation (`/v1/images/generations`)

```bash
curl -sS -X POST http://127.0.0.1:3000/v1/images/generations \
  -H "Authorization: Bearer <GATEWAY_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen-image-3.0","prompt":"Minimalist dark-mode server rack diagram","size":"1024x1024"}'
```

---

## 5. Context Budgets & Stream-Hold Timeouts

### Default Per-Client Character Budgets
Configured in **Logs & Settings** (and `WMADAPTER_OPENCODE_CONTEXT_BUDGET_CHARS` / `WMADAPTER_OPENCLAW_CONTEXT_BUDGET_CHARS`):
- `opencode`: `48,000` chars
- `omp`: `40,000` chars
- `hermes`: `36,000` chars
- `dsh`: `32,000` chars
- `pi`: `32,000` chars
- `openclaw`: `24,000` chars

### Recommended Client Timeouts for Stream-Hold
During a human-in-the-loop Captcha hold (`/challenge/:token`), WMAdapter keeps the SSE stream alive using JSON chunk heartbeats every `streamHeartbeatSeconds` (`5s` default) and `: heartbeat` SSE comments every `10s`, waiting up to `challengeHoldTimeoutSeconds` (`180s` default; configurable `30–600s`). Set your client read/request timeout to **at least `180,000–240,000 ms`** (`timeout_ms = 180000` or higher) so the client does not drop the socket before you click the verification link.
