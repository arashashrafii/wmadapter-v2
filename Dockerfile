# WMAdapter v2 — Headless Linux VPS Container (Node 22 + Playwright Chromium + Xvfb)
FROM mcr.microsoft.com/playwright:v1.52.0-noble

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    WMADAPTER_DATA_DIR=/app/data \
    WMADAPTER_PROFILES_DIR=/app/profiles

# Install application dependencies (pure JS/TS — zero native C++ addons)
COPY package.json ./
RUN npm install --no-audit --no-fund && \
    npm install --no-save --no-audit --no-fund playwright@1.52.0

COPY tsconfig.json tsconfig.client.json index.html vite.config.mts server.ts ./
COPY src ./src

# Build Vite React Control Plane + Node.js Express Gateway Engine
RUN npm run build && \
    mkdir -p /app/data /app/profiles

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Run under xvfb-run so non-headless anti-bot Chromium windows work on headless Linux VPS
CMD ["xvfb-run", "-a", "--server-args=-screen 0 1280x800x24", "node", "dist/server.js"]
