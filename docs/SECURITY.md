# Security Guidance

This summary covers provider account safety when operating WMAdapter v2. For the full technical security architecture, encryption model, reverse-proxy checklist, and ToS isolation controls, see:

- [Security Policy & VPS Checklist](../SECURITY.md)
- [Security Model & Terms of Service Isolation](security-and-tos.md)

## Provider Account Safety

Web providers (`tos: experimental/web`) may challenge or suspend accounts after high-volume browser automation, repeated retries, CAPTCHA loops, or policy-sensitive prompts. Never run automated browser sessions against a primary personal or production account:

- Use dedicated secondary accounts for `deepseek_web`, `qwen_web`, `z_ai_web`, and especially `ai_studio_web`.
- Prefer `tos: safe` official API pools (`gemini_api`, `z_ai_api`, Custom OpenAI APIs) or `api-first-then-web` / `coding/safe-api` routing for routine workloads.
- Keep `data/`, `profiles/`, `.test-state/`, and `.env` out of version control — they hold `data/.master.key`, `data/wmadapter.db`, and browser session state.
- Never store upstream account passwords in `config.yaml`, commands, or logs. Web logins are performed interactively via the encrypted remote browser viewport or normalized session import, and `redact()` scrubs sensitive tokens from logs and `/ready` diagnostics.
