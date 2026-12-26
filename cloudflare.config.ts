import { bindings, defineConfig, exports as cfExports, triggers } from "cf/config";

// Select mode with `--mode test` (default) or `--mode live`.
// Deploy via:
//   npx cf deploy --mode test   (roboapps-server-test)
//   npx cf deploy --mode live   (roboapps-server)
export default defineConfig((ctx) => {
  switch (ctx.mode) {
    case "live": {
      return {
        worker: {
          name: "roboapps-server",
          compatibilityDate: "2026-08-24",
          compatibilityFlags: ["nodejs_compat"],
          entrypoint: "src/index.cf.ts",
          workersDev: false,
          observability: {
            enabled: true,
            logs: {
              enabled: true,
            },
          },
          exports: {
            ShareSessionHub: cfExports.durableObject({
              storage: "sqlite",
            }),
          },
          triggers: [
            triggers.fetch({
              pattern: "roboref.app/api/*",
              zone: "roboref.app",
            }),
            triggers.fetch({
              pattern: "robovolunteers.link/api/*",
              zone: "robovolunteers.link",
            }),
            triggers.scheduled({
              schedule: "0 3 * * *",
            }),
          ],
          env: {
            ENVIRONMENT: bindings.text("live"),
            SERVER_NAME: bindings.text("RoboApps Server"),
            PHOTO_RETENTION_DAYS: bindings.text("60"),
            SESSION_RETENTION_DAYS: bindings.text("30"),
            DB: bindings.d1({
              name: "roboref-db",
              id: "4cc2e2c6-eec4-4f55-bc95-481ca4d3c59e",
            }),
            PHOTOS_BUCKET: bindings.r2({
              name: "roboref-images",
            }),
          },
        },
      };
    }

    case "test":
    default: {
      return {
        worker: {
          name: "roboapps-server-test",
          compatibilityDate: "2026-08-24",
          compatibilityFlags: ["nodejs_compat"],
          entrypoint: "src/index.cf.ts",
          workersDev: true,
          observability: {
            enabled: true,
            logs: {
              enabled: true,
            },
          },
          exports: {
            ShareSessionHub: cfExports.durableObject({
              storage: "sqlite",
            }),
          },
          triggers: [
            triggers.fetch({
              pattern: "test.roboref.app/api/*",
              zone: "roboref.app",
            }),
            triggers.fetch({
              pattern: "test.robovolunteers.link/api/*",
              zone: "robovolunteers.link",
            }),
            triggers.scheduled({
              schedule: "0 3 * * *",
            }),
          ],
          env: {
            ENVIRONMENT: bindings.text("test"),
            SERVER_NAME: bindings.text("RoboApps Server (Test)"),
            ALLOWED_ORIGINS: bindings.text("https://*.james-pearson.workers.dev"),
            PHOTO_RETENTION_DAYS: bindings.text("60"),
            SESSION_RETENTION_DAYS: bindings.text("30"),
            DB: bindings.d1({
              name: "roboref-test-db",
              id: "8bcc2138-47d7-4b1b-9f57-e668abe27b42",
            }),
            PHOTOS_BUCKET: bindings.r2({
              name: "roboref-images-test",
            }),
          },
        },
      };
    }
  }
});
