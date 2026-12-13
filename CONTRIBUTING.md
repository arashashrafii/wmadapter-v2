# Contributing to WMAdapter v2

Thanks for helping improve WMAdapter! Bug reports, provider adapters, selector
updates, docs and tests are all welcome.

Please read the [Code of Conduct](CODE_OF_CONDUCT.md) and
[SECURITY.md](SECURITY.md) before participating. Never open a public issue with
tokens, cookies or personal data.

## Development setup

```bash
git clone https://github.com/arashashrafii/wmadapter-v2.git
cd wmadapter-v2
npm install
cp .env.example .env
npm run build
npm run start:test        # http://127.0.0.1:11556, isolated .test-state/
```

Requirements: Node 20.19+ / 22.12+ / 24. Real browser sessions need Chrome;
without it the gateway runs the simulated driver and everything except live
turns still works.

## Before you open a pull request

```bash
npm run typecheck
npm test
```

- `npm test` runs the gateway audit suite, the humanized-browser suite and the
  SQLite suite.
- Both must pass. Browser tests skip when Chrome is missing.
- Add or update tests for behavior you change.
- Update `CHANGELOG.md` for user-visible changes.
- Keep PRs focused; one logical change per PR.

## Where things live

| I want to… | Go to |
| --- | --- |
| Add or change an HTTP endpoint | `src/server/app/routes/` (register in `app/index.ts`) |
| Change provider selection/fallbacks | `src/server/routerV2.ts`, `src/server/routing/` |
| Add a browser provider | `src/server/providers/`, `store.ts` selector defaults |
| Change persistence | `src/server/sqliteStore.ts` / `src/server/store.ts` |
| Change the dashboard | `src/components/`, `src/api/wmadapterClient.ts` |
| Add a test | `tests/` (`node:test`) |

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the module graph and
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for conventions and debugging tips.

## Coding standards

- TypeScript strict mode; no `any` unless unavoidable and commented.
- Route handlers receive `AppContext`; do not import singletons into routes.
- Throw `HttpError` for client/server errors; never swallow failures silently.
- No secrets in code, fixtures, logs or screenshots.
- Prettier is available (`npm run format`); match surrounding style.

## Commit messages

Conventional Commits are appreciated:

```
feat(providers): add z.ai web selector profile
fix(auth): normalize DeepSeek userToken envelope
docs: document SQLite migration
test(router): cover sticky-spillover exhaustion
```

## Reporting bugs

Use the issue templates. Include:

- WMAdapter version/commit, Node version, OS
- `driverMode` (simulated vs Playwright) and provider id
- redacted logs (`/admin/logs`) and the exact request shape
- for selector drift: the sanitized DOM snapshot from **Selectors & Health**
