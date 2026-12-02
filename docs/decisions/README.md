# Architecture Decision Records

Short, immutable records of significant technical decisions. New decisions use
the next number and the same structure (Context / Decision / Consequences /
Alternatives).

| ADR | Title | Status |
| --- | --- | --- |
| [ADR-0001](ADR-browser-distribution.md) | Browser distribution and profile ownership (legacy v1) | Superseded |
| [ADR-0002](ADR-managed-runtime.md) | Managed browser runtime (legacy v1) | Superseded |
| [ADR-0003](ADR-0003-modular-http-layer.md) | Modular HTTP layer with an explicit application context | Accepted |
| [ADR-0004](ADR-0004-sqlite-store.md) | SQLite as the default persistence backend | Accepted |

The two legacy records describe the Python v1 runtime and are kept for history;
v2 uses per-provider persistent Playwright profiles and `PlaywrightDriver`.
