---
name: Upstream DOM / Selector Drift
about: Report a DOM_DRIFT event when an upstream web UI (DeepSeek, Qwen, Z.ai, Google AI Studio) changes selectors
title: "[Selector Drift]: "
labels: ["dom-drift", "web-provider"]
---

### Affected Web Provider
- [ ] `deepseek_web` (`https://chat.deepseek.com/`)
- [ ] `qwen_web` (`https://chat.qwen.ai/`)
- [ ] `z_ai_web` (`https://chat.z.ai/`)
- [ ] `ai_studio_web` (`https://aistudio.google.com/`)

### Failed Anchor Slot(s)
- [ ] `promptInput`
- [ ] `sendButton`
- [ ] `modelPickerTrigger`
- [ ] `modelOptionList`
- [ ] `stopButton`
- [ ] `responseContainer`
- [ ] `challengeIndicator`

### Self-Healing Outcome
- Did `healProviderSelectors` run? [ ] Yes / [ ] No
- Mode: [ ] `require_approval` / [ ] `auto_apply_verified`
- Model used for healing (e.g., `gemini-4-hydrogen` or `deterministic-dom-analyzer`):
- Did Network Stream Tap (`attachResponseInterceptor`) capture the response? [ ] Yes / [ ] No / [ ] N/A

### Sanitized Interactive DOM Snapshot / Verification Output
*(Paste the compact `<4KB` node list from Providers & Auth -> Selector Health or Evolution Center — never paste cookies or prompt text)*
```json
```
