import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { WebSocketServer as WebSocketServerType, WebSocket } from "ws";
import { WebSocketServer } from "ws";

import type { AppContext } from "./context";
import { isBrowserTargetClosed } from "../browser/remoteLogin";
import { encryptSecret, verifySessionToken } from "../crypto";
import { parseCookies, SESSION_COOKIE_NAME } from "../http/auth";
import type { WebProviderId } from "../store";

/** Return a safe, actionable preview failure without exposing browser details. */
export function classifyRemoteLoginOpenError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (isBrowserTargetClosed(error)) {
    return "The browser session closed while opening the provider page. Close the preview and try again.";
  }
  if (/timeout|timed out|exceeded/i.test(message)) {
    return "The provider browser took too long to open. Check the connection and try opening the preview again.";
  }
  return "Could not open the provider browser. Close this window and try again.";
}

/**
 * Attaches realtime WebSocket endpoints to the HTTP server:
 * - `/v1/realtime` explicitly rejects unsupported clients
 * - `/ws/browser-auth/:provider` streams the remote login viewport
 * - `/ws/challenge-auth/:token` streams the verification viewport
 */
export function attachWebSockets(server: http.Server, ctx: AppContext): WebSocketServerType[] {
  const { store, resilience, router: gatewayRouter } = ctx;

  const wsRealtime = new WebSocketServer({ noServer: true });
  const wsBrowserAuth = new WebSocketServer({ noServer: true });
  const wsChallengeAuth = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    const urlStr = req.url || "/";
    const parsed = new URL(urlStr, "http://127.0.0.1");

    if (parsed.pathname === "/v1/realtime") {
      wsRealtime.handleUpgrade(req, socket, head, (ws) => {
        ws.close(1008, "realtime_not_supported");
      });
      return;
    }

    if (parsed.pathname.startsWith("/ws/browser-auth/")) {
      const cookies = parseCookies(req.headers.cookie);
      const token = parsed.searchParams.get("token") || cookies[SESSION_COOKIE_NAME] || null;
      if (!verifySessionToken(token)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      wsBrowserAuth.handleUpgrade(req, socket, head, (ws) => {
        wsBrowserAuth.emit("connection", ws, req, parsed);
      });
      return;
    }

    if (parsed.pathname.startsWith("/ws/challenge-auth/")) {
      const challengeToken = parsed.pathname.replace("/ws/challenge-auth/", "").trim();
      const valid = gatewayRouter.challengeLinks.validateTokenForProvider(challengeToken);
      if (!valid) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      wsChallengeAuth.handleUpgrade(req, socket, head, (ws) => {
        wsChallengeAuth.emit("connection", ws, req, challengeToken, valid.providerId);
      });
      return;
    }

    socket.destroy();
  });

  async function openBrowserAuthSession(
    ws: WebSocket,
    provider: NonNullable<ReturnType<typeof store.get>["webProviders"][WebProviderId]>,
    options?: { restoreSession?: boolean },
  ) {
    try {
      const session = await gatewayRouter.getBrowserDriver().openInteractiveStream(provider, (frame) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
      }, options);
      if (ws.readyState === ws.OPEN) return session;
      await session.close();
    } catch (error) {
      console.error(`Could not open browser for ${provider.id}`);
      if (ws.readyState === ws.OPEN) {
        ws.send(
          JSON.stringify({
            type: "error",
            message: classifyRemoteLoginOpenError(error),
          }),
        );
        ws.close();
      }
    }
  }

  wsBrowserAuth.on("connection", async (ws: WebSocket, _req: http.IncomingMessage, parsedUrl: URL) => {
    const providerId = parsedUrl.pathname.replace("/ws/browser-auth/", "") as WebProviderId;
    const wp = store.get().webProviders[providerId];
    if (!wp) {
      ws.send(JSON.stringify({ type: "error", message: `Unknown provider ${providerId}` }));
      ws.close();
      return;
    }

    const session = await openBrowserAuthSession(ws, wp);
    if (!session) return;
    let pointerQueue = Promise.resolve();
    let pointerDown = false;

    ws.on("message", async (raw: Buffer | ArrayBuffer | Buffer[]) => {
      try {
        const msg = JSON.parse(raw.toString("utf8")) as {
          type: string;
          phase?: string;
          x?: number;
          y?: number;
          fromX?: number;
          fromY?: number;
          deltaY?: number;
          text?: string;
          key?: string;
          url?: string;
        };
        const { phase, x, y } = msg;
        if (msg.type === "pointer" && typeof x === "number" && typeof y === "number" &&
          Number.isFinite(x) && Number.isFinite(y) &&
          (phase === "down" || phase === "move" || phase === "up" || phase === "cancel")) {
          const next = pointerQueue.then(async () => {
            if (ws.readyState !== ws.OPEN || (phase === "down") === pointerDown) return;
            await session.pointer?.(phase, x, y);
            pointerDown = phase === "down" || phase === "move";
          });
          pointerQueue = next.catch(() => {});
          await next;
        } else if (msg.type === "click" && typeof msg.x === "number" && typeof msg.y === "number") {
          await session.click(msg.x, msg.y);
        } else if (
          msg.type === "drag" &&
          typeof msg.fromX === "number" && typeof msg.fromY === "number" &&
          typeof msg.x === "number" && typeof msg.y === "number" &&
          [msg.fromX, msg.fromY, msg.x, msg.y].every(Number.isFinite)
        ) {
          await session.drag?.(msg.fromX, msg.fromY, msg.x, msg.y);
        } else if (msg.type === "scroll" && typeof msg.deltaY === "number") {
          await session.scroll(msg.deltaY);
        } else if (msg.type === "type" && typeof msg.text === "string") {
          await session.typeText(msg.text);
        } else if (msg.type === "key" && typeof msg.key === "string") {
          await session.pressKey(msg.key);
        } else if (msg.type === "navigate" && typeof msg.url === "string") {
          await session.navigate(msg.url);
        } else if (msg.type === "finish") {
          const exported = await session.exportStorageState();
          store.update((draft) => {
            draft.webProviders[providerId].encryptedStorageState = encryptSecret(exported);
          });
          resilience.resumeProvider(providerId);
          store.appendLog(
            "info",
            providerId,
            "remote_browser_auth_saved",
            `Interactive remote browser auth saved storageState & resumed ${providerId}`,
          );
          const discovery = await gatewayRouter.discovery.discoverForProvider(providerId).catch(() => null);
          ws.send(
            JSON.stringify({
              type: "saved",
              ok: true,
              discoveredCount: discovery?.discovered.length ?? 0,
            }),
          );
        }
      } catch (err) {
        ws.send(
          JSON.stringify({
            type: "error",
            message: err instanceof Error ? err.message : "Remote browser action error",
          }),
        );
      }
    });

    ws.on("close", () => {
      void session.close();
    });
    ws.send(
      JSON.stringify({
        type: "ready",
        route: wp.proxy.enabled && wp.proxy.url.trim() ? "proxy" : "direct",
        message: session.initialNavigationMessage,
      }),
    );
  });

  wsChallengeAuth.on(
    "connection",
    async (ws: WebSocket, _req: http.IncomingMessage, challengeToken: string, providerId: string) => {
      const wp = store.get().webProviders[providerId as WebProviderId];
      if (!wp) {
        ws.send(JSON.stringify({ type: "error", message: `Unknown provider ${providerId}` }));
        ws.close();
        return;
      }

      const isCookieValidation = gatewayRouter.challengeLinks.isCookieValidationToken(challengeToken);
      const candidate = isCookieValidation ? gatewayRouter.challengeLinks.claimCookieValidation(challengeToken) : null;
      if (isCookieValidation && candidate === null) {
        ws.send(JSON.stringify({ type: "error", message: "Validation attempt is expired, cancelled, or already in progress" }));
        ws.close();
        return;
      }
      const isolatedProfile = candidate ? gatewayRouter.challengeLinks.getCookieValidationProfileDir(challengeToken) : null;
      const challengeProvider = candidate
        ? { ...wp, encryptedStorageState: candidate, profileDir: isolatedProfile! }
        : wp;
      const links = gatewayRouter.challengeLinks;
      const session = await openBrowserAuthSession(ws, challengeProvider, {
        restoreSession: Boolean(candidate) && links.needsCookieRestore(challengeToken),
      });
      if (!session) {
        // The attempt stays usable: the user can reload the link until it expires.
        if (candidate) links.releaseCookieValidation(challengeToken);
        return;
      }
      let closing: Promise<void> | undefined;
      const closeSession = () => (closing ??= session.close());
      let finishing = false;
      if (candidate) {
        links.markCookiesRestored(challengeToken);
        if (!links.attachCookieValidationSession(challengeToken, closeSession)) {
          await closeSession();
          await fs.rm(isolatedProfile!, { recursive: true, force: true });
          ws.send(JSON.stringify({ type: "error", message: "Validation attempt expired or cancelled while opening browser" }));
          ws.close();
          return;
        }
      }

      ws.on("message", async (raw: Buffer | ArrayBuffer | Buffer[]) => {
        try {
          const msg = JSON.parse(raw.toString("utf8")) as {
            type: string;
            x?: number;
            y?: number;
            fromX?: number;
            fromY?: number;
            deltaY?: number;
            text?: string;
            key?: string;
            pin?: string;
          };
          if (msg.type === "click" && typeof msg.x === "number" && typeof msg.y === "number") {
            await session.click(msg.x, msg.y);
          } else if (
            msg.type === "drag" &&
            typeof msg.fromX === "number" && typeof msg.fromY === "number" &&
            typeof msg.x === "number" && typeof msg.y === "number" &&
            [msg.fromX, msg.fromY, msg.x, msg.y].every(Number.isFinite)
          ) {
            await session.drag?.(msg.fromX, msg.fromY, msg.x, msg.y);
          } else if (msg.type === "scroll" && typeof msg.deltaY === "number") {
            await session.scroll(msg.deltaY);
          } else if (msg.type === "type" && typeof msg.text === "string") {
            await session.typeText(msg.text);
          } else if (msg.type === "key" && typeof msg.key === "string") {
            await session.pressKey(msg.key);
          } else if (msg.type === "finish") {
            if (!gatewayRouter.challengeLinks.verifyPinIfRequired(msg.pin)) {
              ws.send(JSON.stringify({ type: "error", message: "Invalid verification PIN" }));
              return;
            }
            if (candidate) {
              if (!links.beginCookieValidationFinish(challengeToken)) {
                ws.send(JSON.stringify({ type: "error", message: "Validation attempt is already finishing or no longer active" }));
                return;
              }
              finishing = true;
            }
            const exported = await session.exportStorageState();
            if (candidate) {
              await closeSession();
              const checked = await gatewayRouter.getBrowserDriver().infer(
                { ...challengeProvider, encryptedStorageState: encryptSecret(exported) },
                wp.models[0] ?? wp.id,
                [{ role: "user", content: "Reply with OK." }],
                null,
                true,
              );
              const resolved = gatewayRouter.challengeLinks.completeCookieValidation(
                challengeToken,
                checked.content ?? "",
              );
              if (!resolved) {
                ws.send(JSON.stringify({ type: "error", message: "Validation attempt expired or was already completed" }));
                return;
              }
              ws.send(JSON.stringify({ type: "saved", ok: true, providerId, validation: true }));
              return;
            }
            store.update((draft) => {
              draft.webProviders[providerId as WebProviderId].encryptedStorageState = encryptSecret(exported);
            });
            await session.close();
            const resolved = gatewayRouter.challengeLinks.resolveToken(challengeToken);
            if (!resolved) {
              ws.send(JSON.stringify({ type: "error", message: "Verification link expired or used" }));
              return;
            }
            resilience.resumeProvider(providerId);
            ws.send(JSON.stringify({ type: "saved", ok: true, providerId }));
          }
        } catch (err) {
          // Errors while the user is still interacting (a failed click) keep the attempt alive.
          if (finishing) {
            await links.failCookieValidation(
              challengeToken,
              err instanceof Error ? `Validation failed: ${err.message}` : "Validation failed.",
            );
          }
          ws.send(
            JSON.stringify({
              type: "error",
              message: err instanceof Error ? err.message : "Challenge verification action failed",
            }),
          );
        }
      });

      ws.on("close", () => {
        // A running check finishes on its own; otherwise free the browser, then the claim.
        if (finishing) return;
        void closeSession()
          .catch(() => {})
          .then(() => {
            if (candidate) links.releaseCookieValidation(challengeToken);
          });
      });
    },
  );

  return [wsRealtime, wsBrowserAuth, wsChallengeAuth];
}
