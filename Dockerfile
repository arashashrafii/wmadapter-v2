# WMAdapter v2 — Linux VPS Container (Node 22 + Playwright Chromium + Xvfb)
# The base image version must match the `playwright` version in package.json
# so the bundled Chromium (revision + protocol) is the one the driver expects.
# (Issue #56: this image previously pinned v1.52.0 / Chromium 136 while the
# app installed playwright ^1.66, which expects its bundled Chromium 160.)
FROM mcr.microsoft.com/playwright:v1.66.0-noble

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    WMADAPTER_DATA_DIR=/app/data \
    WMADAPTER_PROFILES_DIR=/app/profiles
# No WMADAPTER_BROWSER_EXECUTABLE pin: Playwright resolves its bundled
# Chromium from PLAYWRIGHT_BROWSERS_PATH (/ms-playwright), keeping the browser
# binary and the driver in lock-step across upgrades.

# Install application dependencies (pure JS/TS — zero native C++ addons).
# Playwright is a devDependency of this repo (`playwright` in package.json),
# so with NODE_ENV=production (set above) a plain `npm install` leaves the
# image without the package, silently dropping driver
# auto-detection to the simulated driver. Install including devDeps in a
# development NODE_ENV for this layer only; the runtime ENV stays production.
COPY package.json ./
RUN NODE_ENV=development npm install --no-audit --no-fund --include=dev

COPY tsconfig.json tsconfig.client.json index.html vite.config.mts server.ts ./
COPY src ./src

# Build Vite React Control Plane + Node.js Express Gateway Engine
RUN npm run build && \
    mkdir -p /app/data /app/profiles

EXPOSE 3000

# Probe the port the process actually listens on: the deployment may override
# PORT (host networking / a different published port), so a hardcoded 3000
# reported the container unhealthy while /health answered on the real port.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Run under a manually started Xvfb so non-headless anti-bot Chromium windows
# work on a headless Linux VPS. (The xvfb-run wrapper script never spawned the
# node child in this image: the container stayed up with only an idle Xvfb,
# nothing listening and no log output. Starting Xvfb directly and exec-ing
# node avoids the wrapper while keeping node as PID 1's exec target.)
CMD ["sh", "-c", "Xvfb :99 -ac -screen 0 1280x800x24 >/dev/null 2>&1 & export DISPLAY=:99; exec node dist/server.js"]
