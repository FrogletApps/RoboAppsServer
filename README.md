# RoboApps Server

Universal sync and API server for **RoboRef** and the **RoboApps** ecosystem, built with **TypeScript** and **Hono**. Designed to run seamlessly both as a **Cloudflare Worker** (cloud sync backed by D1) and as a **Node.js / Raspberry Pi venue server** (local LAN offline sync backed by SQLite).

## Architecture

- **Framework**: [Hono](https://hono.dev) + TypeScript
- **Cloudflare Runtime** (`src/index.cf.ts`): Cloudflare Workers + Cloudflare D1 (`src/adapters/cloudflare-d1.ts`)
- **Node.js / Venue Runtime** (`src/index.node.ts`): `@hono/node-server` + local SQLite (`src/adapters/local-sqlite.ts`), containerized via `Dockerfile.rpi`
- **API Routes** (`src/core/app.ts`):
  - `GET /api/health` — Server health check, name, version info, & LAN discovery
  - `GET /api/version` — Server name and version info (`server`, `version`, using unpadded `vYYYY.M.D+N` format synced with `package.json` via `npm run bump`), also exposed on all responses via the `X-Server-Version` header; `server` defaults to `"RoboApps Server"` and can be overridden via the `SERVER_NAME` environment variable
  - `GET /api/vexevents/*` — Cached proxy for VEX Events API v2
  - `GET /api/sync/pull`, `POST /api/sync/push` — Delta incident note synchronization
  - `GET /api/share/*`, `POST /api/share/*` — Tournament share session management
  - `GET /api/share/events` — Real-time change notifications for active share sessions (SSE on Node.js / LAN venue server, WebSocket via Durable Objects on Cloudflare Workers, with full polling fallback via `/api/sync/pull`)

## Getting Started

```bash
npm install
```

### Run Locally (Node.js / LAN Venue Server)
```bash
npm run dev:node
```

### Run Locally (Cloudflare Worker / cf CLI)
```bash
npm run dev:cf
```

### Build & Test
```bash
# Typecheck, run tests, automatically update version (YYYY.M.D+<git_commit_count>), and compile Node.js bundle
./scripts/build.ps1   # Windows (PowerShell)
./scripts/build.sh    # Linux / macOS
```

### Automatic Versioning (`YYYY.M.D+N`)
Builds (`npm run build:node`, `./scripts/build.ps1`, `./scripts/build.sh`) and deploys (`npm run deploy:cf:test`, `npm run deploy:cf:live`, `./scripts/deploy.ps1`, `./scripts/deploy.sh`) automatically update the version using the current date and Git commit count (`YYYY.M.D+<git_commit_count>`, matching RoboRef), and fall back to monotonically incrementing `+N` across dates when Git is unavailable (e.g., Docker builds), keeping `package.json`, `package-lock.json`, and `src/core/version.ts` in sync.

```bash
# Manually force a version bump
npm run bump

# Skip automatic version bumping for a single build/deploy
./scripts/build.ps1 -SkipVersionBump      # Windows (PowerShell)
./scripts/build.sh --skip-version-bump    # Linux / macOS
SKIP_VERSION_BUMP=1 npm run build:node    # Direct npm script
```

## Deploying to Cloudflare Workers

Configured in `cloudflare.config.ts` with path-based API routes (`test.roboref.app/api/*`, `test.robovolunteers.link/api/*`, `roboref.app/api/*`, and `robovolunteers.link/api/*`):

```bash
# Deploy to Test environment (roboapps-server-test)
./scripts/deploy.ps1 test
# or: npm run deploy:cf:test

# Deploy to Live environment (roboapps-server)
./scripts/deploy.ps1 live
# or: npm run deploy:cf:live
```

### Required Worker Secrets
Before first deployment to a new Worker, configure your VEX Events API token secret:
```bash
npx cf workers secrets update VEX_EVENTS_TOKEN --worker roboapps-server-test
npx cf workers secrets update VEX_EVENTS_TOKEN --worker roboapps-server
```
