---
name: Bug Report
about: Report a crash, routing failure, UI issue, or OpenAI API compatibility bug in WMAdapter v2
title: "[Bug]: "
labels: ["bug"]
---

### Describe the Bug
A clear and concise description of what happened vs. what you expected.

### Environment
- **Deployment mode:** [ ] Local Dev (`npm run dev`) / [ ] Docker Compose / [ ] Bare-metal Node
- **Driver mode (`/health` -> `driverMode`):** [ ] `playwright` / [ ] `simulated`
- **OS / Architecture:** (e.g., Ubuntu 24.04 x86_64, macOS arm64)
- **Client / Agent:** (e.g., OpenCode, OpenClaw, dsh, Hermes, Pi, OMP, curl, Control Plane UI)

### Reproduction Steps
1. Target model or combo used (e.g. `auto/smart`, `auto/coding-free`, `gemini-4-hydrogen`, `ai_studio_web`):
2. Request headers (`X-WMAdapter-Task`, `X-WMAdapter-Async`, `Idempotency-Key`, etc.):
3. Steps to reproduce:

### Logs & `/ready` Snapshot (Redact All Keys & Cookies!)
```json
// Paste sanitized output from /health, /ready, or Logs & Settings export
```

### Checklist
- [ ] I confirmed no API keys, passwords, or `storageState` cookies are pasted above.
- [ ] I verified whether the issue reproduces in `simulated` or `playwright` mode.
