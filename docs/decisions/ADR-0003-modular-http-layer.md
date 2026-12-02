# ADR-0003: Modular HTTP layer with an explicit application context

- Status: Accepted
- Date: 2026-12-02

## Context

`server.ts` had grown to ~2,500 lines: middleware, every admin endpoint, the
OpenAI surface, WebSocket handling and process bootstrap lived in one file and
shared module-level singletons (`store`, `resilience`, `gatewayRouter`). This made
the file hard to navigate, impossible to test in isolation, and a merge-conflict
hotspot for an open-source project.

## Decision

Split the HTTP surface into feature modules under `src/server/app/routes/`, each
exporting `register<Feature>Routes(app, ctx)`. The composition root
(`src/server/app/context.ts`) owns the singletons and passes them as an
`AppContext`; route modules never import them directly. Cross-cutting HTTP
concerns move to `src/server/http/` (`auth`, `errors`, `helpers`). WebSocket and
process lifecycle live in `websocket.ts` / `bootstrap.ts`. `server.ts` becomes a
thin entrypoint.

## Consequences

- **Positive:** each feature is a small file with an explicit dependency list;
  handlers can be reasoned about without scanning 2,500 lines; bootstrap and
  transport concerns are separated from business endpoints.
- **Positive:** tests can construct an isolated context on a temporary data
  directory; future adapters can be injected without editing HTTP code.
- **Negative:** route modules need a small amount of boilerplate (destructuring
  the context, imports).
- **Neutral:** HTTP paths and behavior are unchanged; the refactor is mechanical
  and covered by the existing end-to-end suite.

## Alternatives considered

- Keep the monolith and rely on editor folding — rejected: no boundary
  enforcement, conflicts remain.
- Full hexagonal rewrite with repositories per entity — deferred: high risk for
  no user-visible benefit at the current size.
- Inversify/tsyringe DI container — rejected: one extra dependency and runtime
  indirection for a single composition root.
