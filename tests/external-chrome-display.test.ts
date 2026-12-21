import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { chmod, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { lstatSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
  attachExternalChrome,
  ensureDisplay,
  isDisplayReachable,
  removeStaleSingletonLock,
  stopExternalChrome,
  x11SocketPath,
} from "../src/server/browser/externalChrome";

const unixOnly = process.platform === "win32";

test("x11SocketPath maps local displays and ignores remote ones", () => {
  assert.equal(x11SocketPath(":99"), "/tmp/.X11-unix/X99");
  assert.equal(x11SocketPath(":0.1"), "/tmp/.X11-unix/X0");
  assert.equal(x11SocketPath("unix/:99"), "/tmp/.X11-unix/X99");
  assert.equal(x11SocketPath("unix:99"), "/tmp/.X11-unix/X99");
  assert.equal(x11SocketPath("localhost:12"), "/tmp/.X11-unix/X12");
  assert.equal(x11SocketPath("somehost.example:10.0"), null);
  assert.equal(x11SocketPath(""), null);
});

test(
  "isDisplayReachable distinguishes a live X socket from a stale/missing one",
  { skip: unixOnly },
  async (t) => {
    const socketPath = x11SocketPath(":9876");
    assert.ok(socketPath);
    await mkdir("/tmp/.X11-unix", { recursive: true });
    await rm(socketPath, { force: true });
    // Nothing listening (missing socket, or a stale file left by a dead Xvfb):
    // Chromium would fail with "Missing X server", so this must not be trusted.
    assert.equal(await isDisplayReachable(":9876"), false);

    const server = createServer((socket) => socket.destroy());
    server.listen(socketPath);
    await once(server, "listening");
    t.after(async () => {
      server.close();
      await rm(socketPath, { force: true });
    });
    assert.equal(await isDisplayReachable(":9876"), true);
  },
);

test(
  "ensureDisplay falls back to a private Xvfb when the preset DISPLAY is dead",
  { skip: unixOnly },
  async (t) => {
    const binDir = await mkdtemp(join(tmpdir(), "fake-xvfb-"));
    const originalDisplay = process.env.DISPLAY;
    const originalPath = process.env.PATH;
    t.after(async () => {
      if (originalDisplay === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = originalDisplay;
      process.env.PATH = originalPath ?? "";
      await rm(binDir, { recursive: true, force: true });
    });
    // Minimal Xvfb stand-in: report display 4242 on fd 3 like `Xvfb -displayfd`,
    // then stay alive briefly so the parent can read it.
    const fake = join(binDir, "Xvfb");
    await writeFile(fake, "#!/bin/sh\nprintf '4242\\n' >&3\nsleep 2\n");
    await chmod(fake, 0o755);
    process.env.PATH = `${binDir}:${originalPath ?? ""}`;
    process.env.DISPLAY = ":9877"; // nothing listens here: dead preset display
    assert.equal(await ensureDisplay(), ":4242");
  },
);

test(
  "attachExternalChrome surfaces Chromium stderr and exit code on a failed launch",
  { skip: unixOnly },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "fake-chromium-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const executable = join(dir, "fake-chrome");
    await writeFile(executable, "#!/bin/sh\necho fake-chromium-boom >&2\nsleep 0.2\nexit 7\n");
    await chmod(executable, 0o755);

    let caught: unknown;
    try {
      await attachExternalChrome({
        profileDir: join(dir, "profile"),
        executablePath: executable,
        headless: true,
        viewport: { width: 800, height: 600 },
        connect: async () => {
          throw new Error("must not connect");
        },
      });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof Error, "expected the launch to reject");
    assert.match(caught.message, /Could not start Chromium for this profile/);
    assert.match(caught.message, /exit 7/);
    assert.match(caught.message, /fake-chromium-boom/);
  },
);

test(
  "removeStaleSingletonLock clears locks from another host or a dead pid, keeps live ones",
  { skip: unixOnly },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "singleton-lock-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    // lstat (not access): SingletonLock is a symlink whose target is a
    // hostname-pid string, not a real path, so following it always fails.
    const exists = (name: string) => {
      try {
        lstatSync(join(dir, name));
        return true;
      } catch {
        return false;
      }
    };
    const plantLock = async (target: string) => {
      await symlink(target, join(dir, "SingletonLock"));
      await symlink("missing-socket", join(dir, "SingletonSocket"));
      await symlink("missing-cookie", join(dir, "SingletonCookie"));
    };

    // Lock written by a previous container incarnation (different hostname):
    // Chromium refuses to relaunch with "in use ... on another computer".
    await plantLock(`${hostname()}-previous-container-626`);
    assert.equal(removeStaleSingletonLock(dir), true);
    assert.equal(exists("SingletonLock"), false);
    assert.equal(exists("SingletonSocket"), false);
    assert.equal(exists("SingletonCookie"), false);

    // Same host, pid of a process that has already exited: stale.
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    assert.ok(deadPid && deadPid > 0);
    await plantLock(`${hostname()}-${deadPid}`);
    assert.equal(removeStaleSingletonLock(dir), true);
    assert.equal(exists("SingletonLock"), false);

    // Same host, live pid (this test process): must be left alone.
    await plantLock(`${hostname()}-${process.pid}`);
    assert.equal(removeStaleSingletonLock(dir), false);
    assert.equal(exists("SingletonLock"), true);
    assert.equal(exists("SingletonSocket"), true);
    assert.equal(exists("SingletonCookie"), true);

    // No lock at all.
    await unlink(join(dir, "SingletonLock"));
    assert.equal(removeStaleSingletonLock(dir), false);
  },
);

test(
  "attachExternalChrome clears a stale SingletonLock before launching Chromium",
  { skip: unixOnly },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "fake-chromium-ok-"));
    const profileDir = join(dir, "profile");
    t.after(async () => {
      await stopExternalChrome(profileDir);
      await rm(dir, { recursive: true, force: true });
    });
    await mkdir(profileDir, { recursive: true });
    if (hostname() !== "f10d67e8198d") {
      await symlink("f10d67e8198d-626", join(profileDir, "SingletonLock"));
    }
    const executable = join(dir, "fake-chrome-ok");
    await writeFile(
      executable,
      [
        "#!/bin/sh",
        'for a in "$@"; do case "$a" in --user-data-dir=*) DIR="${a#--user-data-dir=}";; esac; done',
        'printf "12345\\n/devtools/browser/fake\\n" > "$DIR/DevToolsActivePort"',
        "sleep 5",
        "",
      ].join("\n"),
    );
    await chmod(executable, 0o755);

    const seenEndpoints: string[] = [];
    const attached = await attachExternalChrome({
      profileDir,
      executablePath: executable,
      headless: true,
      viewport: { width: 800, height: 600 },
      connect: async (endpoint: string) => {
        seenEndpoints.push(endpoint);
        return {
          contexts: () => [
            {
              pages: () => [],
              newPage: async () => ({}),
              newCDPSession: async () => ({}),
              addCookies: async () => {},
              addInitScript: async () => {},
              storageState: async () => ({}),
            },
          ],
          close: async () => {},
          on: () => {},
        } as never;
      },
    });
    assert.equal(attached.external, true);
    assert.deepEqual(seenEndpoints, ["http://127.0.0.1:12345"]);
    // The stale lock from the "other host" must have been cleared pre-launch.
    assert.throws(() => accessSync(join(profileDir, "SingletonLock")));
    await stopExternalChrome(profileDir);
  },
);
