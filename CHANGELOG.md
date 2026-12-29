# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Web provider cards now offer Discover Models, Proxy, Login, Test and Enable/Disable. Test opens a live chat check with optional selector tools. Credential import, Doctor and breaker controls are no longer on the cards.

### Fixed

- Browser chat waits for longer code responses, ignores chat-creation metadata and captures fresh Z.ai Flash replies for explicitly routed OpenCode requests.

- Test chat uses the selected web provider directly. It reads DeepSeek and Qwen answer frames, opens AI Studio Playground without overwriting a signed-in Google profile, and reads fresh Z.ai assistant turns using GLM-5.3-Flash when configured.

- Explicit browser proxies take precedence over environment `NO_PROXY` domains, including when opening a login preview.

- Remote browser login preview failures now distinguish navigation timeouts
  from closed browser sessions with sanitized messages. A browser that closes
  during initial navigation now fails the preview open, while a navigation
  timeout leaves the preview available for retry (#88).

- Selector snapshot capture waits briefly for provider chat controls to hydrate
  and reports login walls, challenges, and readiness timeouts with safe details
  instead of returning an empty snapshot. Live selector verification now waits
  for the same readiness signal, opens and closes the model picker when checking
  its option list, waits briefly for asynchronous menu options, accepts a visible
  option collection, and reports enabled state separately from selector validity (#74).
  The Providers panel now reports whether picker clicks fail, opening is
  unconfirmed, the related menu has no visible options, or visible options do
  not match the saved chain. Counts are limited to the trigger-associated menu,
  including portals, and verification closes with Escape without choosing a model.
  Verification can recognize a uniquely newly visible role-less model panel;
  ambiguous panels and DOM evaluation failures are reported separately.

### Added

- Provider selector diagnostics now include bounded, sanitized response-region
  structure for DeepSeek, Qwen, AI Studio, and Z.ai. Empty chats are reported as
  `not observed`; response text and session values are not included (#84).
- `WMADAPTER_PROXY_URL` (falling back to `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`,
  with `NO_PROXY` honoured) routes every outbound connection through one proxy
  when a provider has no proxy of its own: both API calls and Playwright/Chromium
  launches. Per-provider dashboard proxies still win, so a container can use a
  host proxy without configuring each provider (#60).
- `NO_PROXY` now also applies to browser launches, not only the API client: a
  provider whose sign-in host is excluded gets a direct browser, and a proxied
  browser receives the list as Chromium's `--proxy-bypass-list`. This lets one
  provider (e.g. DeepSeek, whose CloudFront edge rejects some proxy exits with
  `403 Request blocked`) go direct while every other provider keeps the proxy
  (#67).

### Changed

- Provider cards now group infrequent health, model-discovery, session-state, selector, challenge-freeze and breaker controls under Diagnostics disclosures. Inline help explains their effects and relevant prerequisites while Login and Proxy remain easy to reach (#75).

- Interactive sign-in (**Providers & Auth → Login**) now opens the live browser
  viewport for every web provider, not only Qwen: DeepSeek, Google AI Studio
  and Z.ai use the same headed session, Save-session and storage-state flow
  (#59). Qwen's path is unchanged.
- Automatic routes try healthy official free API models (Gemini and Z.ai pools)
  before other candidates, under every category policy, and skip pool keys whose
  configured `rpmLimit` / `rpdLimit` is used up. Explicit models and combos are unchanged.
- Live image generation is reported as unavailable: web image models and
  `auto/image_gen` are hidden, and image, image-edit and video requests return
  HTTP 501. The simulated placeholder image now needs
  `WMADAPTER_SIMULATE_MEDIA=true`.
- Qwen Login and chat now share one independently launched Chromium, reached over CDP. It runs headed (on Xvfb when there is no display) and stays running after the sign-in panel closes.

### Fixed

- Bound the number of open conversation tabs per Chromium profile and close
  idle tabs independently while other conversations are active.

- Remove dangling Chromium profile-lock symlinks during stale-lock recovery
  while preserving locks held by live local processes.

- Reconnecting to an in-progress chat stream with the same idempotency key
  replays the pending human verification link.

- Docker installs dependencies from `package-lock.json` with `npm ci`, keeping
  Playwright aligned with the Chromium bundled in the base image.
- The Docker image's `HEALTHCHECK` probes the effective `PORT` instead of a
  hardcoded 3000, so a container deployed with a different port (for example
  `PORT=11555` under host networking) is reported healthy again (#65).
- Saved web-provider sessions now restore origin `localStorage` for AI Studio and
  Z.ai (DeepSeek keeps its canonical `userToken` envelope import), so a saved
  session can be reused after a container restart or profile recreation instead
  of only its cookies being loaded (#59).
- The provider health probe now reports a visible password field as a login
  wall for DeepSeek, AI Studio and Z.ai instead of calling the provider healthy
  while it is signed out (#59).
- Browser launches in GPU-less environments (Docker/Xvfb) now expose a
  functional software WebGL (ANGLE SwiftShader) instead of null WebGL
  contexts, matching what any normal desktop Chrome presents to provider
  verification pages (#56).
- Docker sign-in alignment for Qwen Access Verification (#56): the image now
  bundles the Chromium matching the Playwright driver (base image aligned to
  `playwright` in `package.json`; a hard-coded Chromium 136 path that the
  ^1.66 driver did not expect was removed), interactive remote sign-in now
  defaults to a headed browser even without env configuration (including the
  authenticated-proxy fallback that cannot use CDP), and
  `docker-compose.yml` pins `WMADAPTER_BROWSER_HEADLESS=false` with
  `WMADAPTER_QWEN_CDP=true` so Docker launches headed under Xvfb.
- Remote provider sign-in in Docker no longer fails when the image's Xvfb
  (`DISPLAY=:99`) has died: the browser launcher now probes the preset display,
  falls back to a private Xvfb when it is unreachable, clears a stale Chromium
  `SingletonLock` left by a previous container hostname, and reports Chromium's
  exit code/stderr when a launch still fails instead of a generic message (#54).
- Structured output on web providers now asks for valid JSON in the prompt
  (including the expected schema shape), gets exactly one bounded repair
  resend with the validation feedback — counted by the rolling dispatch cap —
  and returns HTTP 502 `structured_output_invalid` when still invalid (#44).
- Provider errors now follow the Python parity contract: rate limits return
  HTTP 429 (with `Retry-After` when the provider reports a delay), timeouts
  HTTP 504, and unexpected failures HTTP 502 with internal detail suppressed.
  Polling a failed async job replays the same mapping, `Idempotency-Key` is
  honoured on the legacy `/v1/completions` route, and the idempotency
  fingerprint ignores JSON key order (a different payload under the same key
  still returns HTTP 409).
- Chat requests with an explicit conversation ID use separate browser tabs per conversation.
- Chat Completions requests without an explicit conversation ID now isolate browser tabs by an implicit identity derived from the first user message (Python parity, #45): distinct openings use distinct tabs with no transcript sharing, and identical openings intentionally reuse one tab. Title requests stay local, and system-only/empty-user requests keep the default page.
- Profile maintenance returns HTTP 409 while conversation tabs are active, so maintenance cannot close them.

- Browser idle cleanup and shutdown wait for queued chat, health, discovery, and selector operations.

- Model discovery on a profile with an eligible warm session now reads the
  active page in place — without closing the context or navigating — instead
  of tearing the warm session down for a one-off context. Discovery still
  waits for the operation ahead of it on the same profile, a failed discovery
  (login wall, page evaluation, or browser launch) releases the queue slot so
  a retry can run, and those failures are reported (`409`/`502`) instead of
  silently falling back to the default catalog. Discovery responses now carry
  an `observation` (`live`, `live+default`, `cached`, or `default`, shown in
  the admin UI) distinguishing live observations from the cached catalog and
  the configured defaults; only live observations stamp `lastDiscoveredAt`.

- Remote browser previews show an initial image when reconnecting to an unchanged tab that has not sent a fresh frame.

- Remote sign-in now maps pointer movement and release to the displayed image area, excluding the canvas border and clipping to the viewport.

- The remote sign-in viewport forwards manual drag gestures. The test server runs Chromium headless by default, matching VPS operation.
- API pool key usage counters now reset after 60 seconds and 24 hours. Before, they
  only grew.
- Automatic routes recheck a pool key's local quota before every attempt: after a
  429 rotation, a key whose quota is already spent is skipped instead of being
  dispatched to, and the request falls back to the next candidate.

### Removed

- OpenClaw-specific plugin, setup snippets, context-budget configuration, and evolution rules.
- Unused local benchmark exports, trajectory captures, Bun lockfile, and metadata file.

### Added

- Human-verification links in the dashboard now open in a new tab of the
  system browser when a desktop/embedded host exposes external-link handling
  (`window.wmadapterHost.openExternalUrl`); otherwise they open in a new tab
  (`target="_blank"`, `noopener noreferrer`) and always offer a copyable URL
  (clipboard, with a selectable-text fallback). Opening the link leaves the
  dashboard view and its pending verification attempt untouched and does not
  consume the one-time challenge token.

- Optional rolling 60-second cap per web provider (`antiBot.maxRequestsPerMinute`,
  off by default). It counts submitted prompts, including repairs and admin live
  checks. A full window returns HTTP 429 with `Retry-After`, or moves on to the
  next route candidate. Cancelled jobs are not submitted. API-key providers are
  not affected.

- Qwen Login opens the interactive Chromium session when Playwright is available. Sign in there and select Save session to capture the session without copying cookies.

- Cookie validation challenges now resume against the isolated candidate session, report the result in the original form, and support cancellation/expiry without replacing saved credentials. Reloading the verification link keeps the attempt usable until it expires.

- Temporary environment-backed provider profiles: `.env` can configure Gemini/Z.ai key pools, custom OpenAI-compatible APIs, all four web providers, their models and proxies. Environment mode clears provider credentials loaded from the store when a variable is empty; `.env.example` lists the complete profile.

- Provider cookie validation reuses the persistent browser profile so it shares the provider tab with chat tests. Human verification links open a separate browser tab, and Qwen CAPTCHA checks retain their correct challenge type.

- Qwen Test chat streams a human verification link and resumes the same test after confirmation. The verification viewport accepts manual drag gestures.

- Manual verification recovery is now shared by every browser-backed provider
  (`deepseek_web`, `qwen_web`, `ai_studio_web`, `z_ai_web`): streaming chat,
  provider Test chat, and the Doctor probe use the same challenge
  classification and one-time verification link, show a clear
  waiting/resolved/expired/cancelled state, and resume the original operation
  exactly once after the user verifies (expiry/cancel release the attempt).
  Test chat now returns `202` with a verification link instead of a dead-end
  `409`, and attempts can be polled/cancelled via
  `/admin/manual-verification/:attemptId`.

- Web browser responses receive at most one safe repair after a confirmed
  submission when a post-tool answer is empty or the tool protocol is invalid.
  Challenges, login walls, rate limits, cancellations and uncertain submissions
  are not retried; a second invalid response returns an explicit error.
  A request that starts during the Send fallback checks suppresses the click.

- Web tool calls are preserved through JSON and SSE: multiple calls keep their
  declared order with unique generated IDs, correlated tool results are
  validated against pending call IDs, and surrounding text is preserved in
  `message.content` and SSE deltas. Qwen XML wrappers preserve all declared
  invocations in source order without exposing the wrapper as content.
  Only declared tools with valid JSON object
  arguments are accepted; missing/null arguments and prose-inferred calls are
  rejected. The web prompt includes tool call IDs on calls and results.

- Web prompt budgeting now drops whole history blocks instead of slicing
  characters; required directives, the final request and complete tool schemas
  are preserved, and requests are rejected before browser submission when those
  required blocks alone exceed the browser budget.

- SQLite persistence (`data/wmadapter.db`) with WAL, `synchronous=FULL`,
  a one-time `store.json` migration and a JSON rollback switch.
- Humanized DeepSeek drives: stable per-profile fingerprint, stealth init
  script, curved pointer paths, per-key typing with think-pauses and a verified
  composer write before `Enter`.
- Challenge/`NEEDS_AUTH` classification for browser turns, surfaced through
  `/admin/providers/:id/test-chat` and the provider state.
- hCaptcha detection during a DeepSeek turn: the provider answers HTTP 200 with
  `{"code":40303,"msg":"CHALLENGE_REQUIRED"}`, so the driver now detects the
  banner and fails in seconds with a verification link/message instead of
  waiting out the 180 s answer timeout.
- Diagnostics: `scripts/diagnostics/mock-deepseek.mjs` and
  `scripts/diagnostics/e2e-humanized-turn.ts` for browser runs with no provider
  traffic; `tests/humanized-browser.test.ts` and `tests/store-sqlite.test.ts`.
- Project governance: MIT license, Contributor Covenant, CI matrix, Prettier,
  EditorConfig, development and architecture guides.
- Per-provider egress proxies for API-key providers (Gemini pool, Z.ai pool and
  each custom OpenAI-compatible API) with encrypted proxy passwords and HTTP
  CONNECT/SOCKS-aware outbound client.
- API key validation from the dashboard: `POST /admin/api-keys/validate` performs
  an authenticated model-list call through the provider's proxy and reports
  status, latency, egress and actionable failure reasons without echoing keys.
- Simplified control plane: the Overview is one request-outcome chart (sent,
  completed, no response) plus provider health; Routing shows one endpoint with
  one default model and a policy per task; Clients exposes an "all combos or one
  model" switch that updates every client config at once.
- Contextual help: a `HelpTip` question-mark control on every page and on the
  non-obvious sections (outcomes, access mode, proxies, backup, combo steps).
- API key editing: label, RPM/RPD, assigned models, replacement key and status
  are editable in place from the key drawer (`update_api_key`).
- Saving an API key now also saves the surrounding egress proxy atomically;
  testing a key uses the proxy currently shown in the form, even before saving.

### Added

- `src/server/providers/webProtocol.ts`: a full port of the Python v1 tool-text
  protocol — `<tool_call>`, DeepSeek tool tokens, DSML invocations, Qwen
  `<invoke>` XML, LangChain `Action:/Action Input:`, fenced/bare JSON calls,
  conservative unescaped-quote recovery for `write`/`exec`, schema-guided
  argument repair, renderer toolbar cleanup and tab-table to Markdown
  normalization. Used by every browser turn and covered by
  `tests/web-protocol.test.ts` (16 cases).

### Changed

- Browser turns receive a human prompt instead of a labelled transcript:
  a single plain message is sent verbatim, plain history becomes a short quoted
  conversation ("You said/You replied"), and role labels plus the tool protocol
  appear only when tools or tool results are actually present. The tool
  instruction is one sentence with a compact command list, and native-only tools
  (image/video generators) are stripped from web turns.
- Web prompts are capped at `settings.contextBudgets.web` (12 000 chars,
  `WMADAPTER_WEB_CONTEXT_BUDGET_CHARS`), a hard limit before typing as well as a
  context trim, so long agent instructions cannot be pasted into a chat box.

- Browser providers keep one warm Playwright session per profile and reuse the
  current chat page across turns (idle timeout 5 min, `WMADAPTER_SESSION_IDLE_MS`),
  matching the Python v1 runtime. Previously every request launched a new
  Chromium, navigated to the provider root (creating a new chat) and closed it,
  and an extra health check launched a second browser first. Challenge/login
  turns close the warm session so the remote viewport can take the profile.

- `server.ts` is now a thin entrypoint. HTTP features live in
  `src/server/app/routes/*` behind an explicit `AppContext`; WebSocket and
  process bootstrap are separate modules.
- DeepSeek `userToken` is normalized to
  `{"value":"<token>","__version":"0"}` on save and restore. A bare token or a
  numeric `__version` previously made the browser app log itself out.
- JSON store writes now fsync the temp file and the directory entry.

### Fixed

- "Validate token" validated but never persisted; the dashboard now validates
  and saves in one action.
- DeepSeek health checks could report an AWS WAF / CloudFront interstitial as a
  healthy page, then fail the turn after a wasted click cycle.
- The provider drawer no longer unmounts during a background refresh, which had
  discarded an enabled proxy and made it look like the setting reverted.
- A slow initial proxy load can no longer overwrite a proxy saved moments later.
- Image generation no longer returns a placeholder 1×1 PNG from a live driver;
  when no verified image flow exists the endpoint returns a clear 503 instead of
  a fake success.

## [2.0.0] - 2026-12-02

### Added

- OpenAI-compatible `/v1` gateway (chat, streaming, responses, images, async
  jobs) with task classification, routing combos and load distribution.
- Dashboard control plane: provider pools, browser sessions, routing,
  evolution center, logs and settings.
- Playwright browser sessions with persistent profiles, remote login viewport
  and challenge-link pause/resume.
- DeepSeek token import, Qwen cookie import and AI Studio capability controls.

[Unreleased]: https://github.com/arashashrafii/wmadapter-v2/compare/v2.0.0...HEAD
[2.0.0]: https://github.com/arashashrafii/wmadapter-v2/releases/tag/v2.0.0
