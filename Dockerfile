# WMAdapter v2 — Headless Linux VPS Container (Node 22 + Playwright Chromium + Xvfb)
FROM mcr.microsoft.com/playwright:v1.52.0-noble

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    WMADAPTER_DATA_DIR=/app/data \
    WMADAPTER_PROFILES_DIR=/app/profiles \
    WMADAPTER_BROWSER_EXECUTABLE=/ms-playwright/chromium-1169/chrome-linux/chrome

# Install application dependencies (pure JS/TS — zero native C++ addons).
# Playwright must land in the same install: a follow-up
# `npm install --no-save playwright@1.52.0` was pruned again by the next
# install/build layer, leaving the image without the package — driver
# auto-detection then silently fell back to the simulated driver.
COPY package.json ./
RUN npm install --no-audit --no-fund playwright@1.52.0

COPY tsconfig.json tsconfig.client.json index.html vite.config.mts server.ts ./
COPY src ./src

# Build Vite React Control Plane + Node.js Express Gateway Engine
RUN npm run build && \
    mkdir -p /app/data /app/profiles

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Run under a manually started Xvfb so non-headless anti-bot Chromium windows
# work on a headless Linux VPS. (The xvfb-run wrapper script never spawned the
# node child in this image: the container stayed up with only an idle Xvfb,
# nothing listening and no log output. Starting Xvfb directly and exec-ing
# node avoids the wrapper while keeping node as PID 1's exec target.)
CMD ["sh", "-c", "Xvfb :99 -ac -screen 0 1280x800x24 >/dev/null 2>&1 & export DISPLAY=:99; exec node dist/server.js"]
