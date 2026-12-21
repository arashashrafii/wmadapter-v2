import fs from "node:fs";
import path from "node:path";

import { getDataDir } from "./crypto";
import {
  FileStoreRepository,
  hydrateStoreData,
  type StorePersistenceBackend,
  type WMAdapterStoreData,
} from "./store";

/**
 * SQLite-backed persistence for the gateway store.
 *
 * The panel/engine model is a single nested document, so it is persisted as one
 * snapshot row inside a real transaction. Compared to a JSON file this gives:
 *
 * - crash-safe writes (WAL + synchronous=FULL), no truncated/empty store;
 * - concurrent readers (backup export, `sqlite3` shell) never see a half write;
 * - a revision counter for change detection and future incremental tables.
 *
 * `node:sqlite` ships with the supported Node.js 26 runtime, so no native build
 * step is required.
 * On older runtimes the factory falls back to the JSON store (now fsynced).
 */

interface StateRow {
  revision: number;
  data: string;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL,
    data TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

export class SqlitePersistenceBackend implements StorePersistenceBackend {
  private readonly db: import("node:sqlite").DatabaseSync;
  private readonly dbPath: string;
  private readonly legacyJsonPath: string;
  private migratedFrom: string | null = null;
  private revision = 0;

  constructor(filename = "wmadapter.db") {
    const dataDir = getDataDir();
    this.dbPath = path.join(dataDir, filename);
    this.legacyJsonPath = path.join(dataDir, "store.json");
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = FULL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
    this.restrictPermissions();
  }

  get revisionNumber(): number {
    return this.revision;
  }

  get databasePath(): string {
    return this.dbPath;
  }

  get migrationSource(): string | null {
    return this.migratedFrom;
  }

  load(): unknown | null {
    const row = this.db.prepare("SELECT revision, data FROM state WHERE id = 1").get() as
      StateRow | undefined;
    if (row) {
      this.revision = Number(row.revision);
      try {
        return JSON.parse(row.data) as unknown;
      } catch {
        // A corrupt snapshot must not silently wipe credentials: keep it aside.
        this.moveCorruptSnapshotAside(row.data);
        return null;
      }
    }
    // One-time migration from the previous JSON store.
    if (fs.existsSync(this.legacyJsonPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.legacyJsonPath, "utf8")) as unknown;
        const backup = `${this.legacyJsonPath}.pre-sqlite.bak`;
        if (!fs.existsSync(backup)) {
          fs.copyFileSync(this.legacyJsonPath, backup);
          fs.chmodSync(backup, 0o600);
        }
        fs.renameSync(this.legacyJsonPath, `${this.legacyJsonPath}.migrated`);
        this.migratedFrom = this.legacyJsonPath;
        // Persist the first SQLite snapshot now, so the database is the single
        // source of truth even if the process dies right after migration.
        this.save(hydrateStoreData(parsed as never));
        return parsed;
      } catch {
        return null;
      }
    }
    return null;
  }

  save(data: WMAdapterStoreData): void {
    const payload = JSON.stringify(data);
    const nextRevision = this.revision + 1;
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `INSERT INTO state (id, revision, data, updated_at) VALUES (1, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, data = excluded.data, updated_at = excluded.updated_at`,
        )
        .run(nextRevision, payload, new Date().toISOString());
      this.db
        .prepare(
          "INSERT INTO meta (key, value) VALUES ('schema_version', '1'), ('revision', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .run(String(nextRevision));
      this.db.exec("COMMIT;");
      this.revision = nextRevision;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  close(): void {
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Best effort: the database remains consistent without the checkpoint.
    }
    this.db.close();
  }

  /** Exports the current snapshot as JSON without touching the live file. */
  exportSnapshot(): unknown | null {
    const row = this.db.prepare("SELECT data FROM state WHERE id = 1").get() as { data: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.data) as unknown;
  }

  private moveCorruptSnapshotAside(raw: string): void {
    const target = `${this.dbPath}.corrupt-${Date.now()}.json`;
    try {
      fs.writeFileSync(target, raw, { mode: 0o600 });
    } catch {
      // Ignore: the corrupt row is still readable through sqlite3 if needed.
    }
  }

  private restrictPermissions(): void {
    for (const file of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
      try {
        if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
      } catch {
        // Non-POSIX platforms ignore chmod.
      }
    }
  }
}

/**
 * Builds the store used by the server: SQLite when the runtime supports it,
 * otherwise the fsynced JSON store. `WMADAPTER_STORE=json` forces the legacy
 * path (rollback switch); `WMADAPTER_STORE=sqlite` forces SQLite or throws.
 */
export function createStoreRepository(filename = "wmadapter.db"): FileStoreRepository {
  const requested = process.env.WMADAPTER_STORE?.trim().toLowerCase();
  if (requested === "json") {
    return new FileStoreRepository("store.json");
  }
  try {
    const backend = new SqlitePersistenceBackend(filename);
    const repo = new FileStoreRepository(filename, backend);
    if (backend.migrationSource) {
      console.warn(`[store] migrated ${backend.migrationSource} into ${backend.databasePath}`);
    }
    return repo;
  } catch (error) {
    if (requested === "sqlite") throw error;
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[store] SQLite unavailable (${message}); using the JSON store.`);
    return new FileStoreRepository("store.json");
  }
}

/** Hydrates a raw snapshot; re-exported so the backend and tests share one path. */
export { hydrateStoreData };
