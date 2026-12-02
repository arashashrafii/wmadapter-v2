import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { encryptSecret } from "../src/server/crypto";
import { createStoreRepository, SqlitePersistenceBackend } from "../src/server/sqliteStore";
import { FileStoreRepository, hydrateStoreData } from "../src/server/store";

/** Node < 22.5 has no `node:sqlite`; the gateway falls back to the JSON store. */
const sqliteAvailable = (() => {
  try {
    require("node:sqlite");
    return true;
  } catch {
    return false;
  }
})();

test(
  "SQLite store: create, persist, reload, and keep secrets encrypted",
  { skip: !sqliteAvailable },
  async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-sqlite-"));
    const previous = process.env.WMADAPTER_DATA_DIR;
    process.env.WMADAPTER_DATA_DIR = dataDir;
    t.after(() => {
      if (previous === undefined) delete process.env.WMADAPTER_DATA_DIR;
      else process.env.WMADAPTER_DATA_DIR = previous;
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const repo = createStoreRepository();
    assert.ok(fs.existsSync(path.join(dataDir, "wmadapter.db")), "SQLite database must be created");
    assert.equal(fs.existsSync(path.join(dataDir, "store.json")), false, "no JSON store should appear");

    const ciphertext = encryptSecret("super-secret-proxy-password");
    repo.update((draft) => {
      draft.auth.adminPasswordHash = "scrypt:test:test";
      draft.webProviders.deepseek_web.proxy = {
        enabled: true,
        url: "http://127.0.0.1:8888",
        username: "proxyuser",
        encryptedPassword: ciphertext,
      };
      draft.webProviders.deepseek_web.encryptedStorageState = encryptSecret('{"cookies":[]}');
      draft.settings.streamWatchdogSeconds = 1234;
    });
    repo.appendLog("info", "deepseek_web", "test_event", "hello from sqlite");
    const gatewayKey = repo.getGatewayApiKeyPlaintext();
    assert.ok(gatewayKey.length > 8);
    repo.close?.();

    // Reading the raw database must never expose plaintext secrets.
    const rawDb = [
      fs.readFileSync(path.join(dataDir, "wmadapter.db")),
      fs.existsSync(path.join(dataDir, "wmadapter.db-wal"))
        ? fs.readFileSync(path.join(dataDir, "wmadapter.db-wal"))
        : Buffer.alloc(0),
    ].join("\n");
    assert.equal(rawDb.includes("super-secret-proxy-password"), false);
    assert.equal(rawDb.includes(gatewayKey), false);
    assert.ok(rawDb.includes("v2:"), "secrets use the v2 AES-256-GCM envelope");

    // A fresh repository (process restart) sees the same state and logs.
    const reopened = createStoreRepository();
    assert.equal(reopened.get().settings.streamWatchdogSeconds, 1234);
    assert.equal(reopened.get().webProviders.deepseek_web.proxy.username, "proxyuser");
    assert.ok(reopened.get().logs.some((l) => l.eventCode === "test_event"));
    reopened.close?.();
  },
);

test(
  "SQLite store: migrates an existing store.json once and keeps a rollback copy",
  { skip: !sqliteAvailable },
  async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-migrate-"));
    const previous = process.env.WMADAPTER_DATA_DIR;
    process.env.WMADAPTER_DATA_DIR = dataDir;
    t.after(() => {
      if (previous === undefined) delete process.env.WMADAPTER_DATA_DIR;
      else process.env.WMADAPTER_DATA_DIR = previous;
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    // Seed a legacy store through the JSON repository.
    const legacy = new FileStoreRepository("store.json");
    legacy.update((draft) => {
      draft.settings.streamWatchdogSeconds = 4321;
      draft.webProviders.deepseek_web.models = ["deepseek-chat", "deepseek-reasoner"];
    });
    assert.ok(fs.existsSync(path.join(dataDir, "store.json")));

    const backend = new SqlitePersistenceBackend("wmadapter.db");
    const migrated = new FileStoreRepository("wmadapter.db", backend);
    assert.equal(backend.migrationSource, path.join(dataDir, "store.json"));
    assert.equal(migrated.get().settings.streamWatchdogSeconds, 4321);
    assert.equal(migrated.get().webProviders.deepseek_web.models.length, 2);
    assert.ok(fs.existsSync(path.join(dataDir, "store.json.pre-sqlite.bak")), "rollback copy must exist");
    assert.equal(
      fs.existsSync(path.join(dataDir, "store.json")),
      false,
      "legacy file is no longer a second source of truth",
    );
    migrated.close?.();

    // Second boot must not re-import (legacy file gone, DB row wins).
    const again = createStoreRepository();
    assert.equal(again.get().settings.streamWatchdogSeconds, 4321);
    again.close?.();
  },
);

test("SQLite store: concurrent writes stay consistent and every revision lands", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-concurrent-"));
  const previous = process.env.WMADAPTER_DATA_DIR;
  process.env.WMADAPTER_DATA_DIR = dataDir;
  t.after(() => {
    if (previous === undefined) delete process.env.WMADAPTER_DATA_DIR;
    else process.env.WMADAPTER_DATA_DIR = previous;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const repo = createStoreRepository();
  await Promise.all(
    Array.from({ length: 25 }, (_, i) =>
      Promise.resolve().then(() => repo.appendLog("info", "deepseek_web", `event_${i}`, `message ${i}`)),
    ),
  );
  repo.close?.();

  const reopened = createStoreRepository();
  const codes = new Set(reopened.get().logs.map((l) => l.eventCode));
  for (let i = 0; i < 25; i += 1) assert.ok(codes.has(`event_${i}`), `missing event_${i}`);
  assert.ok(reopened.get().logs.length <= 500);
  reopened.close?.();
});

test("hydrateStoreData fills API proxy defaults for old stores", () => {
  const hydrated = hydrateStoreData({
    version: 2,
    geminiPool: { enabled: true, keys: [] },
    zaiPool: { enabled: true, keys: [] },
    customApis: [{ id: "custom_x", name: "X", baseUrl: "https://x.test/v1", models: ["m"], enabled: true }],
  } as never);
  assert.deepEqual(hydrated.geminiPool.proxy, {
    enabled: false,
    url: "",
    username: "",
    encryptedPassword: "",
  });
  assert.equal(hydrated.zaiPool.proxy.enabled, false);
  assert.deepEqual(hydrated.customApis[0].proxy, {
    enabled: false,
    url: "",
    username: "",
    encryptedPassword: "",
  });
});

test("hydrateStoreData fills new fields without dropping user data", () => {
  const hydrated = hydrateStoreData({
    version: 2,
    settings: { streamWatchdogSeconds: 99 },
    webProviders: {
      deepseek_web: { enabled: false, models: ["deepseek-chat"] },
    },
  } as never);
  assert.equal(hydrated.version, 2);
  assert.equal(hydrated.settings.streamWatchdogSeconds, 99);
  assert.equal(hydrated.webProviders.deepseek_web.enabled, false);
  assert.deepEqual(hydrated.webProviders.deepseek_web.models, ["deepseek-chat"]);
  assert.ok(hydrated.webProviders.deepseek_web.selectorProfile.selectors.promptInput.length > 0);
  assert.ok(hydrated.settings.contextBudgets.opencode > 0);
});

test("WMADAPTER_STORE=json keeps the fsynced JSON store", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-json-"));
  const previousDir = process.env.WMADAPTER_DATA_DIR;
  const previousStore = process.env.WMADAPTER_STORE;
  process.env.WMADAPTER_DATA_DIR = dataDir;
  process.env.WMADAPTER_STORE = "json";
  t.after(() => {
    if (previousDir === undefined) delete process.env.WMADAPTER_DATA_DIR;
    else process.env.WMADAPTER_DATA_DIR = previousDir;
    if (previousStore === undefined) delete process.env.WMADAPTER_STORE;
    else process.env.WMADAPTER_STORE = previousStore;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const repo = createStoreRepository();
  repo.update((draft) => {
    draft.settings.streamWatchdogSeconds = 77;
  });
  assert.ok(fs.existsSync(path.join(dataDir, "store.json")));
  assert.equal(fs.existsSync(path.join(dataDir, "wmadapter.db")), false);
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, "store.json"), "utf8")) as {
    settings: { streamWatchdogSeconds: number };
  };
  assert.equal(raw.settings.streamWatchdogSeconds, 77);
});
