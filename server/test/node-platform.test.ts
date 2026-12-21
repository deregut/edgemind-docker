import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { startNodeServer, nodeSegmentBudget } from "../src/platform/node";
import { createTestDatabase, testEnv } from "./helpers";

describe("node platform (long-running server)", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: Server;
  const port = 30000 + Math.floor(Math.random() * 20000);
  const base = `http://127.0.0.1:${port}`;

  beforeAll(async () => {
    db = await createTestDatabase();
    const dir = mkdtempSync(join(tmpdir(), "edgemind-static-"));
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>EdgeMind</title>");
    writeFileSync(join(dir, "assets", "app-abc.js"), "console.log(1)");
    server = startNodeServer({ port, host: "127.0.0.1", staticDir: dir, env: { ...testEnv(db.url), EDGEMIND_SCHEDULER: "off" } }) as unknown as Server;
    await new Promise((r) => setTimeout(r, 200));
  });
  afterAll(async () => {
    process.removeAllListeners("SIGTERM");
    process.removeAllListeners("SIGINT");
    await new Promise((r) => server.close(r));
    await db.drop();
  });

  it("serves /healthz, /api, static assets and the SPA fallback from one process", async () => {
    expect(await (await fetch(`${base}/healthz`)).text()).toBe("ok");
    const status = await (await fetch(`${base}/api/status`)).json();
    expect(status.db.ok).toBe(true);
    const asset = await fetch(`${base}/assets/app-abc.js`);
    expect(asset.headers.get("cache-control")).toContain("immutable");
    const spa = await fetch(`${base}/chat/some-id`);
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("<title>EdgeMind</title>");
    const api404 = await fetch(`${base}/api/definitely-not-a-route`);
    expect(api404.headers.get("content-type")).toContain("application/json");
  });

  it("segment budget: default 600 s, configurable 30–3600 s", () => {
    expect(nodeSegmentBudget({})).toEqual({ softMs: 600_000 });
    expect(nodeSegmentBudget({ EDGEMIND_SEGMENT_SECONDS: "120" })).toEqual({ softMs: 120_000 });
    expect(nodeSegmentBudget({ EDGEMIND_SEGMENT_SECONDS: "5" })).toEqual({ softMs: 600_000 });
    expect(nodeSegmentBudget({ EDGEMIND_SEGMENT_SECONDS: "99999" })).toEqual({ softMs: 3_600_000 });
  });
});
