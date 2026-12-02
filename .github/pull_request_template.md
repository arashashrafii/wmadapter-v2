## Summary
Describe the changes in this pull request and link any related issue.

## Area Changed
- [ ] Gateway `/v1/*` (`src/server/app/routes/openai.ts`, `src/server/routerV2.ts`)
- [ ] Providers / Browser Driver / Self-Healing (`src/server/providers*`, `src/server/browser*`)
- [ ] App shell / HTTP modules (`src/server/app/*`, `src/server/http/*`)
- [ ] Persistence (`src/server/store.ts`, `src/server/sqliteStore.ts`)
- [ ] Routing / Resilience / Challenge Links (`src/server/routing/*`, `src/server/resilience*`)
- [ ] Evolution Center (`src/server/evolution/*`)
- [ ] Control Plane UI (`src/components/*`)
- [ ] Documentation / Templates (`README.md`, `docs/*`, `.env.example`)

## Verification Checklist
- [ ] `npm run typecheck` passes with zero TypeScript errors
- [ ] `npm run build` succeeds cleanly
- [ ] `npm test` passes (or the reason it was not run is explained)
- [ ] Tested in `simulated` and/or `playwright` driver mode (specify which):
- [ ] Confirmed `tos: safe` isolation and no hardcoded secrets or unredacted credentials
- [ ] Updated relevant docs in `README.md` / `docs/` if routes, env vars, or models changed
- [ ] Updated `CHANGELOG.md` for user-visible changes
