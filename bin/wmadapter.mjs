#!/usr/bin/env node
import { spawn } from "node:child_process";
import "dotenv/config";
import { readFile } from "node:fs/promises";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const project = fileURLToPath(new URL("../", import.meta.url));
const [command = "help", ...args] = process.argv.slice(2);
const help = `WMAdapter V2
  serve [--test]                   Start the gateway
  status                           Show gateway health, readiness, and setup status
  setup                            Create the dashboard password from stdin
  login                            Read the admin password from stdin; print a session token
  providers | overview | jobs | logs | settings | routing | evolution
  validate PROVIDER                Validate the saved DeepSeek token
  validate PROVIDER --stdin        Validate a DeepSeek token or Qwen cookies from stdin
  save-session PROVIDER            Save a DeepSeek token or Qwen cookies from stdin
  test-chat PROVIDER               Send a short live chat using the saved session
  discover PROVIDER                Refresh a provider's models
  provider-action PROVIDER ACTION [JSON_FILE|-]
  request METHOD /PATH [JSON_FILE|-]   Call a gateway or dashboard API (use - for stdin)

Environment
  WMADAPTER_URL          Gateway origin, default http://127.0.0.1:11555
  WMADAPTER_ADMIN_TOKEN  Admin token from login
  WMADAPTER_API_KEY      Bearer key for /v1 requests

Test server: wmadapter-v2 serve --test
Test client: export WMADAPTER_URL=http://127.0.0.1:11556
`;

const routes = new Map([
  ["providers", "/admin/providers"], ["overview", "/admin/overview"], ["jobs", "/admin/jobs"],
  ["logs", "/admin/logs"], ["settings", "/admin/settings"], ["routing", "/admin/combos"],
  ["evolution", "/admin/evolution"],
]);

async function readStdin() {
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
  return input.replace(/\r?\n$/, "");
}

async function jsonInput(source) {
  return source === "-" ? await readStdin() : source ? await readFile(source, "utf8") : undefined;
}

async function request(method, path, body, acceptedStatus) {
  if (!/^\/(?:admin|api|v1)(?:\/|\?|$)|^\/(?:health|ready)$/.test(path) || path.includes("\\")) {
    throw new Error("Provide a local API path such as /admin/providers.");
  }
  const base = new URL(process.env.WMADAPTER_URL || "http://127.0.0.1:11555");
  const url = new URL(path, base.origin);
  if (url.origin !== base.origin || url.pathname.startsWith("//")) throw new Error("Invalid API path.");
  const token = url.pathname.startsWith("/v1/") ? process.env.WMADAPTER_API_KEY : process.env.WMADAPTER_ADMIN_TOKEN;
  const response = await fetch(url, {
    method,
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body,
    redirect: "error",
  });
  if (response.ok && response.body && response.headers.get("content-type")?.includes("text/event-stream")) {
    await pipeline(Readable.fromWeb(response.body), process.stdout);
    return undefined;
  }
  const raw = await response.text();
  let payload;
  try { payload = JSON.parse(raw); } catch { payload = raw; }
  if (!response.ok && response.status !== acceptedStatus) {
    throw new Error(`HTTP ${response.status} ${payload?.error?.message ?? payload?.message ?? response.statusText}`);
  }
  return payload;
}

function providerPath(id) {
  if (!id || !/^[\w-]+$/.test(id)) throw new Error("Provide a provider ID from wmadapter-v2 providers.");
  return `/admin/providers/${id}`;
}

/** Reads PORT/HOST from the YAML config so both environments bind their own port. */
function serverSettings(configPath) {
  const settings = { host: null, port: null };
  try {
    const raw = readFileSync(configPath, "utf8");
    const match = raw.match(/^server:\s*$[\s\S]*?(?=^[^\s#]|$(?![\s\S]))/m);
    const block = match ? match[0] : raw;
    const host = block.match(/^\s+host:\s*["']?([\w.:-]+)["']?\s*$/m);
    const port = block.match(/^\s+port:\s*(\d+)\s*$/m);
    if (host) settings.host = host[1];
    if (port) settings.port = Number(port[1]);
  } catch {
    // Fall back to defaults below.
  }
  return settings;
}


/** Test runs should drive a real browser when Chrome is installed. */
function chromeForTest() {
  for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
    if (existsSync(candidate)) return { WMADAPTER_BROWSER_EXECUTABLE: candidate };
  }
  return {};
}

async function serve(test) {
  const config = resolve(project, test ? "config.test.yaml" : "config.yaml");
  if (!existsSync(config)) throw new Error("Configuration file missing. Run ./install.sh first.");
  if (!existsSync(resolve(project, "dist/server.js"))) throw new Error("Build missing. Run ./install.sh first.");
  const declared = serverSettings(config);
  // Tests get a dedicated, persistent state directory inside the checkout so a
  // saved provider session survives restarts (unlike a /tmp directory). The
  // product store is never touched by the test environment.
  const stateRoot = test ? resolve(project, ".test-state") : resolve(homedir(), ".local/state/wmadapter-v2");
  const env = {
    ...process.env,
    NODE_ENV: "production",
    WMADAPTER_CONFIG: config,
    HOST: declared.host || process.env.HOST || "127.0.0.1",
    PORT: String(declared.port ?? (test ? 11556 : 11555)),
    ...(test ? {
      WMADAPTER_DATA_DIR: resolve(stateRoot, "data"),
      WMADAPTER_PROFILES_DIR: resolve(stateRoot, "profiles"),
      ...(process.env.WMADAPTER_BROWSER_HEADLESS === undefined && process.env.DISPLAY
        ? { WMADAPTER_BROWSER_HEADLESS: "false" }
        : {}),
      ...(process.env.WMADAPTER_BROWSER_EXECUTABLE ? {} : chromeForTest()),
    } : {}),
  };
  for (const dir of [env.WMADAPTER_DATA_DIR, env.WMADAPTER_PROFILES_DIR]) {
    if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const child = spawn(process.execPath, ["dist/server.js"], { cwd: project, env, stdio: "inherit" });
  process.once("SIGINT", () => child.kill("SIGINT"));
  process.once("SIGTERM", () => child.kill("SIGTERM"));
  await new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      process.exitCode = code ?? 0;
      resolveExit();
    });
  });
}

async function main() {
  if (["help", "-h", "--help"].includes(command)) {
    console.log(help);
    return;
  }
  if (command === "serve") {
    if (args.length > 1 || (args[0] && args[0] !== "--test")) throw new Error("Usage: wmadapter-v2 serve [--test]");
    await serve(args[0] === "--test");
    return;
  }
  if (command === "setup" || command === "login") {
    const password = await readStdin();
    if (!password) throw new Error("Supply the dashboard password on stdin.");
    if (command === "login") {
      const session = await request("POST", "/api/auth/login", JSON.stringify({ password }));
      console.log(session.token);
    } else {
      await request("POST", "/api/onboarding/complete", JSON.stringify({ adminPassword: password }));
      console.log("Dashboard initialized. Run wmadapter-v2 login to authenticate.");
    }
    return;
  }
  let result;
  if (command === "status") {
    const [health, readiness, auth] = await Promise.all([
      request("GET", "/health"), request("GET", "/ready", undefined, 503), request("GET", "/api/auth/status"),
    ]);
    result = { health, readiness, onboardingRequired: auth.onboardingRequired };
  } else if (routes.has(command)) {
    result = await request("GET", routes.get(command));
  } else if (command === "request") {
    const [method, path, file] = args;
    const verb = method?.toUpperCase();
    if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(verb) || !path) throw new Error("Usage: wmadapter-v2 request METHOD /PATH [JSON_FILE|-]");
    result = await request(verb, path, await jsonInput(file));
  } else if (["validate", "save-session", "test-chat", "discover", "provider-action"].includes(command)) {
    const [id, option, file] = args;
    const path = providerPath(id);
    if (command === "validate" || command === "save-session") {
      const checkOnly = command === "validate";
      const useStdin = !checkOnly || option === "--stdin";
      if (id !== "deepseek_web" && (id !== "qwen_web" || !useStdin)) {
        throw new Error("Use deepseek_web or qwen_web. For Qwen validation, supply cookies with --stdin.");
      }
      const value = useStdin ? (await readStdin()).trim() : "";
      if (useStdin && !value) throw new Error("No session credential was supplied on stdin.");
      const body = id === "deepseek_web" ? { sessionToken: value, checkOnly } : { cookieHeader: value, checkOnly };
      result = await request("POST", `${path}/storage-state`, JSON.stringify(body));
    } else if (command === "provider-action") {
      if (!option) throw new Error("Usage: wmadapter provider-action PROVIDER ACTION [JSON_FILE|-]");
      const input = await jsonInput(file);
      result = await request("POST", `${path}/action`, JSON.stringify({ action: option, payload: input ? JSON.parse(input) : {} }));
    } else {
      result = await request("POST", `${path}/${command}`);
    }
  } else {
    throw new Error(`Unknown command: ${command}. Run wmadapter-v2 help.`);
  }
  if (result !== undefined) console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
