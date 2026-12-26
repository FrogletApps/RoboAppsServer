import { describe, it } from "node:test";
import assert from "node:assert";
import { createSyncApp, isAllowedOrigin } from "../src/core/app.js";
import cloudflareConfig from "../cloudflare.config.js";
import type { StorageAdapter, ShareSessionRecord, IncidentNoteRecord, EventRecord } from "../src/core/types.js";

class DummyStorageAdapter implements StorageAdapter {
  async init(): Promise<void> {}
  async getEvent(): Promise<EventRecord | null> { return null; }
  async saveEvent(): Promise<void> {}
  async getNotesSince(): Promise<IncidentNoteRecord[]> { return []; }
  async applyNoteChanges(): Promise<{ latestVersion: number }> { return { latestVersion: 0 }; }
  async createShareSession(s: ShareSessionRecord): Promise<ShareSessionRecord> { return s; }
  async getShareSession(): Promise<ShareSessionRecord | null> { return null; }
  async getActiveShareSessionBySku(): Promise<ShareSessionRecord | null> { return null; }
  async addParticipant(): Promise<{ session: ShareSessionRecord }> { throw new Error("not implemented"); }
  async removeParticipant(): Promise<{ session: ShareSessionRecord | null }> { return { session: null }; }
  async updateShareSession(): Promise<void> {}
}

describe("CORS Security Middleware & Origin Validation", () => {
  describe("isAllowedOrigin unit tests", () => {
    it("allows official RoboRef and Volunteer Hub domains", () => {
      assert.strictEqual(isAllowedOrigin("https://roboref.app"), true);
      assert.strictEqual(isAllowedOrigin("https://test.roboref.app"), true);
      assert.strictEqual(isAllowedOrigin("https://staging.roboref.app:8443"), true);
      assert.strictEqual(isAllowedOrigin("https://roboref.fyi"), true);
      assert.strictEqual(isAllowedOrigin("https://www.roboref.fyi"), true);
      assert.strictEqual(isAllowedOrigin("https://test.roboref.fyi"), true);
      assert.strictEqual(isAllowedOrigin("https://staging.roboref.fyi:8443"), true);
      assert.strictEqual(isAllowedOrigin("https://robovolunteers.link"), true);
      assert.strictEqual(isAllowedOrigin("https://test.robovolunteers.link"), true);
      assert.strictEqual(isAllowedOrigin("https://staging.robovolunteers.link:8443"), true);
      assert.strictEqual(isAllowedOrigin("https://roboref-volunteer-hub.james-pearson.workers.dev"), true);
    });

    it("allows localhost and 127.0.0.1", () => {
      assert.strictEqual(isAllowedOrigin("http://localhost"), true);
      assert.strictEqual(isAllowedOrigin("http://localhost:3000"), true);
      assert.strictEqual(isAllowedOrigin("https://localhost:8443"), true);
      assert.strictEqual(isAllowedOrigin("http://127.0.0.1:8080"), true);
    });

    it("allows private IPv4 networks (RFC 1918)", () => {
      assert.strictEqual(isAllowedOrigin("http://10.0.0.1:3000"), true);
      assert.strictEqual(isAllowedOrigin("http://172.16.0.2:8080"), true);
      assert.strictEqual(isAllowedOrigin("http://172.31.255.255:3000"), true);
      assert.strictEqual(isAllowedOrigin("http://192.168.1.100:8000"), true);
      assert.strictEqual(isAllowedOrigin("http://192.168.0.1"), true);
    });

    it("allows mDNS local hostnames (*.local)", () => {
      assert.strictEqual(isAllowedOrigin("http://roboref.local:3000"), true);
      assert.strictEqual(isAllowedOrigin("http://raspberrypi.local"), true);
    });

    it("allows explicit env ALLOWED_ORIGINS", () => {
      assert.strictEqual(isAllowedOrigin("https://custom-referee.com", "https://custom-referee.com"), true);
      assert.strictEqual(
        isAllowedOrigin("https://custom-referee.com", "https://other.com, https://custom-referee.com"),
        true
      );
      assert.strictEqual(isAllowedOrigin("https://any-domain.com", "*"), true);
    });

    it("supports wildcard host patterns in ALLOWED_ORIGINS", () => {
      const workersPattern = "https://*.james-pearson.workers.dev";
      assert.strictEqual(
        isAllowedOrigin("https://robovolunteers-test.james-pearson.workers.dev", workersPattern),
        true
      );
      assert.strictEqual(
        isAllowedOrigin("https://roboref-test.james-pearson.workers.dev", workersPattern),
        true
      );
      assert.strictEqual(
        isAllowedOrigin("https://a1b2c3d4-robovolunteers-test.james-pearson.workers.dev", workersPattern),
        true
      );
      assert.strictEqual(
        isAllowedOrigin("https://a1b2c3d4-roboref-test.james-pearson.workers.dev", workersPattern),
        true
      );
      assert.strictEqual(
        isAllowedOrigin("https://a1b2c3d4-roboref-volunteer-hub.james-pearson.workers.dev", workersPattern),
        true
      );
      assert.strictEqual(
        isAllowedOrigin("https://RoboVolunteers-Test.James-Pearson.Workers.Dev", workersPattern),
        true
      );
      assert.strictEqual(
        isAllowedOrigin("https://roboref-test.james-pearson.workers.dev:443", workersPattern),
        true
      );

      // Apex, wrong scheme, wrong port
      assert.strictEqual(isAllowedOrigin("https://james-pearson.workers.dev", workersPattern), false);
      assert.strictEqual(
        isAllowedOrigin("http://roboref-test.james-pearson.workers.dev", workersPattern),
        false
      );
      assert.strictEqual(
        isAllowedOrigin("https://roboref-test.james-pearson.workers.dev:8443", workersPattern),
        false
      );
      assert.strictEqual(
        isAllowedOrigin(
          "https://roboref-test.james-pearson.workers.dev:8443",
          "https://*.james-pearson.workers.dev:8443"
        ),
        true
      );
      assert.strictEqual(
        isAllowedOrigin(
          "https://roboref-test.james-pearson.workers.dev:8443",
          "https://*.james-pearson.workers.dev:*"
        ),
        true
      );

      // Lookalikes and malformed hostnames against wildcard pattern
      assert.strictEqual(
        isAllowedOrigin("https://roboref-test.evil.workers.dev", workersPattern),
        false
      );
      assert.strictEqual(
        isAllowedOrigin("https://evil-james-pearson.workers.dev", workersPattern),
        false
      );
      assert.strictEqual(
        isAllowedOrigin("https://roboref-test.evil-james-pearson.workers.dev", workersPattern),
        false
      );
      assert.strictEqual(
        isAllowedOrigin("https://roboref-test.james-pearson.workers.dev.evil.com", workersPattern),
        false
      );
      assert.strictEqual(
        isAllowedOrigin("https://.james-pearson.workers.dev", workersPattern),
        false
      );

      // Label-prefix wildcard pattern
      const previewPattern = "https://*-robovolunteers-test.james-pearson.workers.dev";
      assert.strictEqual(
        isAllowedOrigin("https://a1b2c3d4-robovolunteers-test.james-pearson.workers.dev", previewPattern),
        true
      );
      assert.strictEqual(
        isAllowedOrigin("https://pr-42-robovolunteers-test.james-pearson.workers.dev", previewPattern),
        true
      );
      assert.strictEqual(
        isAllowedOrigin("https://robovolunteers-test.james-pearson.workers.dev", previewPattern),
        false
      );
      assert.strictEqual(
        isAllowedOrigin("https://evil.robovolunteers-test.james-pearson.workers.dev", previewPattern),
        false
      );
      assert.strictEqual(
        isAllowedOrigin("https://a1b2c3d4-robovolunteers-test.evil.workers.dev", previewPattern),
        false
      );

      // Multiple comma-separated entries with whitespace & empty segments
      const multiEnv = " https://custom.org, , https://*.james-pearson.workers.dev ";
      assert.strictEqual(isAllowedOrigin("https://custom.org", multiEnv), true);
      assert.strictEqual(
        isAllowedOrigin("https://roboref-test.james-pearson.workers.dev", multiEnv),
        true
      );
      assert.strictEqual(isAllowedOrigin("https://evil.org", multiEnv), false);

      // Unsafe / malformed wildcard patterns are rejected
      assert.strictEqual(isAllowedOrigin("https://evil.com", "https://*"), false);
      assert.strictEqual(isAllowedOrigin("https://evil.com", "https://*.*"), false);
      assert.strictEqual(isAllowedOrigin("https://roboref.evil", "https://roboref.*"), false);
      assert.strictEqual(
        isAllowedOrigin(
          "https://roboref-test.james-pearson.workers.dev",
          "https://*.james-pearson.workers.dev/path"
        ),
        false
      );
    });

    it("rejects unauthorized external domains", () => {
      assert.strictEqual(isAllowedOrigin("https://evil.com"), false);
      assert.strictEqual(isAllowedOrigin("https://roboref.app.evil.com"), false);
      assert.strictEqual(isAllowedOrigin("https://roboref.fyi.evil.com"), false);
      assert.strictEqual(isAllowedOrigin("https://robovolunteers.link.evil.com"), false);
      assert.strictEqual(isAllowedOrigin("https://evil-roboref.app"), false);
      assert.strictEqual(isAllowedOrigin("https://evil-roboref.fyi"), false);
      assert.strictEqual(isAllowedOrigin("https://evil-robovolunteers.link"), false);
      assert.strictEqual(isAllowedOrigin("https://roboref-test.evil.workers.dev"), false);
      assert.strictEqual(isAllowedOrigin("https://robovolunteers-test.james-pearson.workers.dev"), false);
      assert.strictEqual(isAllowedOrigin("https://roboref-test.james-pearson.workers.dev"), false);
      assert.strictEqual(
        isAllowedOrigin("https://a1b2c3d4-robovolunteers-test.james-pearson.workers.dev"),
        false
      );
      assert.strictEqual(
        isAllowedOrigin("https://a1b2c3d4-roboref-volunteer-hub.james-pearson.workers.dev"),
        false
      );
      assert.strictEqual(isAllowedOrigin("https://evil.com/foo.roboref.app"), false);
      assert.strictEqual(isAllowedOrigin("https://user@roboref.app"), false);
      assert.strictEqual(isAllowedOrigin("https://.roboref.app"), false);
      assert.strictEqual(isAllowedOrigin("https://roboref.app/"), false);
      assert.strictEqual(isAllowedOrigin("http://roboref.app"), false);
      assert.strictEqual(isAllowedOrigin("http://192.168.1.999"), false);
      assert.strictEqual(isAllowedOrigin("http://8.8.8.8:8080"), false);
      assert.strictEqual(isAllowedOrigin("http://172.32.0.1"), false);
      assert.strictEqual(isAllowedOrigin(""), false);
    });
  });

  describe("CORS HTTP Endpoint integration tests", () => {
    it("returns Access-Control-Allow-Origin for allowed official origin", async () => {
      const app = createSyncApp(new DummyStorageAdapter());
      const res = await app.request("/api/health", {
        headers: { Origin: "https://roboref.app" },
      });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers.get("Access-Control-Allow-Origin"), "https://roboref.app");
    });

    it("returns Access-Control-Allow-Origin for roboref.fyi origin", async () => {
      const app = createSyncApp(new DummyStorageAdapter());
      const res = await app.request("/api/health", {
        headers: { Origin: "https://roboref.fyi" },
      });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers.get("Access-Control-Allow-Origin"), "https://roboref.fyi");
    });

    it("returns Access-Control-Allow-Origin for robovolunteers.link origin", async () => {
      const app = createSyncApp(new DummyStorageAdapter());
      const res = await app.request("/api/health", {
        headers: { Origin: "https://robovolunteers.link" },
      });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers.get("Access-Control-Allow-Origin"), "https://robovolunteers.link");
    });

    it("returns Access-Control-Allow-Origin for Volunteer Hub worker origin", async () => {
      const app = createSyncApp(new DummyStorageAdapter());
      const res = await app.request("/api/health", {
        headers: { Origin: "https://roboref-volunteer-hub.james-pearson.workers.dev" },
      });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(
        res.headers.get("Access-Control-Allow-Origin"),
        "https://roboref-volunteer-hub.james-pearson.workers.dev"
      );
    });

    it("returns Access-Control-Allow-Origin for local IP origin", async () => {
      const app = createSyncApp(new DummyStorageAdapter());
      const res = await app.request("/api/health", {
        headers: { Origin: "http://192.168.1.50:8080" },
      });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers.get("Access-Control-Allow-Origin"), "http://192.168.1.50:8080");
    });

    it("returns Access-Control-Allow-Origin for mDNS .local origin", async () => {
      const app = createSyncApp(new DummyStorageAdapter());
      const res = await app.request("/api/health", {
        headers: { Origin: "http://roboref.local:3000" },
      });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers.get("Access-Control-Allow-Origin"), "http://roboref.local:3000");
    });

    it("does NOT set Access-Control-Allow-Origin for disallowed external origin", async () => {
      const app = createSyncApp(new DummyStorageAdapter());
      const res = await app.request("/api/health", {
        headers: { Origin: "https://evil.com" },
      });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers.get("Access-Control-Allow-Origin"), null);
    });

    it("allows custom origins passed in env ALLOWED_ORIGINS", async () => {
      const app = createSyncApp(new DummyStorageAdapter());
      const res = await app.request(
        "/api/health",
        {
          headers: { Origin: "https://my-custom-domain.org" },
        },
        { ALLOWED_ORIGINS: "https://my-custom-domain.org" }
      );

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers.get("Access-Control-Allow-Origin"), "https://my-custom-domain.org");
    });

    it("allows test and preview workers.dev origins when test ALLOWED_ORIGINS is configured", async () => {
      const app = createSyncApp(new DummyStorageAdapter());
      const testEnv = { ALLOWED_ORIGINS: "https://*.james-pearson.workers.dev" };
      const allowedOrigins = [
        "https://robovolunteers-test.james-pearson.workers.dev",
        "https://roboref-test.james-pearson.workers.dev",
        "https://a1b2c3d4-robovolunteers-test.james-pearson.workers.dev",
        "https://a1b2c3d4-roboref-volunteer-hub.james-pearson.workers.dev",
      ];

      for (const origin of allowedOrigins) {
        const healthRes = await app.request("/api/health", { headers: { Origin: origin } }, testEnv);
        assert.strictEqual(healthRes.status, 200);
        assert.strictEqual(healthRes.headers.get("Access-Control-Allow-Origin"), origin);

        const versionRes = await app.request("/api/version", { headers: { Origin: origin } }, testEnv);
        assert.strictEqual(versionRes.status, 200);
        assert.strictEqual(versionRes.headers.get("Access-Control-Allow-Origin"), origin);

        const preflightRes = await app.request(
          "/api/vexevents/events",
          {
            method: "OPTIONS",
            headers: {
              Origin: origin,
              "Access-Control-Request-Method": "GET",
            },
          },
          testEnv
        );
        assert.strictEqual(preflightRes.headers.get("Access-Control-Allow-Origin"), origin);
      }

      for (const rejected of [
        "https://roboref-test.evil.workers.dev",
        "https://evil-roboref.app",
      ]) {
        const res = await app.request("/api/health", { headers: { Origin: rejected } }, testEnv);
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.headers.get("Access-Control-Allow-Origin"), null);
      }
    });

    it("rejects test and preview workers.dev origins by default without ALLOWED_ORIGINS (live mode)", async () => {
      const app = createSyncApp(new DummyStorageAdapter());
      for (const origin of [
        "https://robovolunteers-test.james-pearson.workers.dev",
        "https://roboref-test.james-pearson.workers.dev",
        "https://a1b2c3d4-robovolunteers-test.james-pearson.workers.dev",
        "https://a1b2c3d4-roboref-volunteer-hub.james-pearson.workers.dev",
      ]) {
        const res = await app.request("/api/health", { headers: { Origin: origin } });
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.headers.get("Access-Control-Allow-Origin"), null);
      }
    });

    it("handles requests without Origin header (native apps)", async () => {
      const app = createSyncApp(new DummyStorageAdapter());
      const res = await app.request("/api/health");

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers.get("Access-Control-Allow-Origin"), null);
    });
  });

  describe("cloudflare.config.ts CORS bindings", () => {
    it("configures wildcard workers.dev ALLOWED_ORIGINS in test mode and keeps live mode strict", () => {
      const resolveConfig = cloudflareConfig as unknown as (ctx: { mode?: string }) => {
        worker: { env?: Record<string, { type: string; value?: string }> };
      };
      const testCfg = resolveConfig({ mode: "test" });
      const liveCfg = resolveConfig({ mode: "live" });

      assert.deepStrictEqual(testCfg.worker.env?.ALLOWED_ORIGINS, {
        type: "text",
        value: "https://*.james-pearson.workers.dev",
      });
      assert.strictEqual(liveCfg.worker.env?.ALLOWED_ORIGINS, undefined);
    });
  });
});
