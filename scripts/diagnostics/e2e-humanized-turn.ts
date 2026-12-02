/**
 * End-to-end verification of the humanized browser turn against a local
 * DeepSeek-like mock (no live provider traffic).
 *
 *   node --experimental-strip-types scripts/diagnostics/e2e-humanized-turn.ts
 *
 * Start the mock first: `node scripts/diagnostics/mock-deepseek.mjs`.
 */
import { FileStoreRepository } from "../../src/server/store";
import { PlaywrightDriver } from "../../src/server/browserDriver";
import { encryptSecret } from "../../src/server/crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

const MOCK_ORIGIN = process.env.MOCK_ORIGIN ?? "http://127.0.0.1:18090";

/** The mock writes its event ring buffer here when MOCK_STATE_DIR is set. */
async function readProbe(stateDir: string): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await fs.readFile(path.join(stateDir, "probe.json"), "utf-8")) as Record<string, unknown>;
  } catch {
    return { probeMissing: true };
  }
}

async function main() {
  const store = new FileStoreRepository("store.json");
  const base = store.get().webProviders.deepseek_web;
  const origin = new URL(MOCK_ORIGIN).origin;
  const profile = `/tmp/wm-e2e/profile-${Date.now()}`;
  const provider = {
    ...base,
    loginUrl: origin + "/",
    profileDir: profile,
    encryptedStorageState: encryptSecret(
      JSON.stringify({
        cookies: [],
        origins: [{ origin, localStorage: [{ name: "userToken", value: "mock_token_" + "x".repeat(48) }] }],
      }),
    ),
  };
  const driver = new PlaywrightDriver();
  const health = await driver.checkHealth(provider);
  console.log("[health]", health.ok, health.challengeType ?? "-", health.detail);
  const started = Date.now();
  const reply = await driver.infer(
    provider,
    "deepseek-chat",
    [
      { role: "system", content: "Be terse." },
      { role: "user", content: "What is 6*7? Reply briefly." },
    ],
    null,
    true,
    true,
  );
  console.log("[reply]", JSON.stringify(reply.content), "in", Date.now() - started, "ms");
  console.log("[probe]", JSON.stringify(await readProbe(process.env.MOCK_STATE_DIR ?? "/tmp/wm-e2e")));
  process.exit(reply.content ? 0 : 1);
}

main().catch((error) => {
  console.error("[error]", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  process.exit(1);
});
