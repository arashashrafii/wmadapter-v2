# ADR-0004: SQLite as the default persistence backend

- Status: Accepted
- Date: 2026-12-02

## Context

The gateway store was a JSON document rewritten in full on every mutation. The
atomic rename protected readers, but the temp file was never fsynced, and a
power loss could leave a valid filename with truncated content. The file also
grew with logs and telemetry (bounded at 500 entries each), so every request
rewrote the whole document several times. Multi-process operators had no safe
way to read state while the gateway was running.

## Decision

Persist the same in-memory document as one snapshot row in SQLite
(`data/wmadapter.db`) using the built-in `node:sqlite` module:

- WAL journal, `synchronous=FULL`, one transaction per mutation, revision counter.
- `store.json` is imported once, copied to `store.json.pre-sqlite.bak`, and
  renamed so the database is the single source of truth.
- `WMADAPTER_STORE=json` keeps the fsynced JSON store as a rollback path;
  `sqlite` fails fast instead of silently falling back. On runtimes without
  `node:sqlite`, the gateway uses the JSON store automatically.

## Consequences

- **Positive:** crash-consistent writes, no truncated store, concurrent readers
  (`sqlite3`, backup export), explicit revision for diagnostics.
- **Positive:** zero native build step and no extra dependency (`node:sqlite`).
- **Negative:** the model is still one document, so a mutation rewrites the whole
  snapshot; normalising logs/telemetry into their own tables is future work.
- **Neutral:** backups remain JSON (`/admin/backup`), now generated from the
  database.

## Alternatives considered

- `better-sqlite3` — prebuilt binaries are convenient but add a native install
  step that breaks some VPS/Alpine setups.
- Per-entity tables now — a much larger migration with little benefit at the
  current document size; the backend seam keeps the option open.
- Stay on JSON with fsync only — fixes truncation but not concurrent reads or
  the rewrite cost.
