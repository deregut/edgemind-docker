/** edgemind-docker additions to the Node platform: SPA serving details, features, x-forwarded-proto, local_exec registration, private-Space cron. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Harness, textReply } from "./harness";
import { TestClient } from "./helpers";
import { S3Mock } from "./s3-mock";
import { createNodeServer, nodeDatabase, nodePlatform } from "../src/platform/node";

const dir = mkdtempSync(join(tmpdir(), "em-static-"));
mkdirSync(join(dir, "assets"));
writeFileSync(join(dir, "index.html"), "<!doctype html><title>EdgeMind</title>");
writeFileSync(join(dir, "assets", "app-abc123.js"), "console.log(1)");
writeFileSync(join(dir, "manifest.webmanifest"), "{}");
writeFileSync(join(dirname(dir), `${dir.split("/").pop()}-secret.txt`), "outside");
function dirname(p: string) {
  return p.slice(0, p.lastIndexOf("/"));
}

const s3 = new S3Mock();
const h = new Harness({ deps: { s3Fetch: s3.fetch } });
let server: ReturnType<typeof createNodeServer>;
let client: TestClient;
const get = (path: string, init: RequestInit = {}) => server.fetch(new Request(`http://localhost${path}`, init));

beforeAll(async () => {
  await h.setup();
  server = createNodeServer({
    env: { ...h.env, EDGEMIND_EXEC_DIR: join(dir, "..", `${dir.split("/").pop()}-exec`) },
    staticDir: dir,
    deps: { getDatabase: () => h.t.database, fetch: h.fetch, s3Fetch: s3.fetch, agent: { heartbeatMs: 40, llmRetry: { maxRetries: 0 } } },
  });
  client = new TestClient({ request: (p, init) => server.fetch(new Request(p, init)) }, {});
  client.cookies = h.cookies;
});
afterAll(async () => {
  server?.close();
  await h.teardown();
  rmSync(dir, { recursive: true, force: true });
  rmSync(`${dir}-secret.txt`, { force: true });
  rmSync(`${dir}-exec`, { recursive: true, force: true });
});

describe("node platform", () => {
  it("serves the SPA: files, immutable assets, SPA fallback, 404 for missing assets, no traversal", async () => {
    const idx = await get("/");
    expect(idx.status).toBe(200);
    expect(idx.headers.get("content-type")).toMatch(/text\/html/);
    expect(idx.headers.get("cache-control")).toBe("no-cache");
    expect(await idx.text()).toContain("<title>EdgeMind</title>");

    const js = await get("/assets/app-abc123.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toMatch(/javascript/);
    expect(js.headers.get("cache-control")).toMatch(/immutable/);

    const spa = await get("/c/123?x=1");
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("<title>EdgeMind</title>");
    expect((await get("/settings")).status).toBe(200);

    expect((await get("/assets/missing.js")).status).toBe(404);
    expect((await get(`/..%2F${dir.split("/").pop()}-secret.txt`)).status).toBe(404);
    // URL parsing already collapses dot segments: this is just an unknown SPA route → index.html, never /etc/passwd
    const dots = await get("/%2e%2e/%2e%2e/etc/passwd");
    expect(await dots.text()).toContain("<title>EdgeMind</title>");
    expect((await get("/", { method: "HEAD" })).status).toBe(200);
    expect((await get("/", { method: "POST" })).status).toBe(404);
    expect(await (await get("/healthz")).text()).toBe("ok");
  });

  it("routes /api to the app: status reports the node platform and its features", async () => {
    const r = await get("/api/status");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toMatch(/json/);
    const body = await r.json();
    expect(body).toMatchObject({ platform: "node", features: { localExec: true, stdioMcp: true }, db: { ok: true } });
    expect((await get("/api/nope")).status).toBe(401); // the API's own auth, not the static handler
    const nf = await client.get("/nope");
    expect(nf).toMatchObject({ status: 404, body: { error: "not_found" } });
  });

  it("restores https behind a TLS-terminating proxy (CSRF origin + secure cookies)", async () => {
    const r = await server.fetch(new Request("http://edgemind.hf.space/api/status", { headers: { "x-forwarded-proto": "https" } }));
    expect(r.headers.getSetCookie().join(";")).toMatch(/Secure/i);
  });

  it("registers local_exec (and points code_run at it)", async () => {
    const p = await client.get("/permissions");
    expect(p.status).toBe(200);
    const names = p.body.tools.map((t: any) => t.name);
    expect(names).toContain("local_exec");
    expect(p.body.tools.find((t: any) => t.name === "code_run").description).toMatch(/local_exec/);
    const off = createNodeServer({ env: { ...h.env, EDGEMIND_LOCAL_EXEC: "false", EDGEMIND_STDIO_MCP: "0" }, deps: { getDatabase: () => h.t.database, s3Fetch: s3.fetch } });
    const st = await (await off.fetch(new Request("http://localhost/api/status"))).json();
    expect(st.features).toEqual({ localExec: false, stdioMcp: false });
    off.close();
  });

  it("runs background turns in-process and answers the in-process scheduler tick", async () => {
    h.script.push(textReply("背景完成"));
    const r = await client.post("/chat", { content: "hi", mode: "background", modelId: h.modelRowId });
    expect(r.status).toBe(202);
    let status = "";
    for (let i = 0; i < 100 && status !== "completed"; i++) {
      await new Promise((res) => setTimeout(res, 50));
      status = (await client.get(`/runs/${r.body.runId}`)).body.status ?? (await client.get(`/runs/${r.body.runId}`)).body.run?.status;
    }
    expect(status).toBe("completed");

    const t = await server.tick("http://127.0.0.1:7860");
    expect(t.status).toBe(200);
    expect(await t.json()).toMatchObject({ claimed: 0 });
  });

  it("external dispatcher behind a private HF Space: ?token= wins over an Authorization header carrying the HF token", async () => {
    const token = (await client.post("/settings/cron/token", {})).body.token as string;
    const tick = (q: string, auth: string) => server.fetch(new Request(`http://localhost/api/cron/tick${q}`, { method: "POST", headers: { authorization: auth } }));
    expect((await tick(`?token=${encodeURIComponent(token)}`, "Bearer hf_space_access_token")).status).toBe(200);
    expect((await tick("", `Bearer ${token}`)).status).toBe(200); // the classic form still works
    expect((await tick("?token=wrong", `Bearer ${token}`)).status).toBe(401);
  });

  it("budgets have no hard cap; database driver choice", () => {
    const p = nodePlatform({});
    expect(p.segment!.hardMs).toBeUndefined();
    expect(p.background!.hardMs).toBeUndefined();
    expect(p.segment!.softMs).toBe(600_000);
    expect(nodePlatform({ EDGEMIND_SEGMENT_SECONDS: "1800" }).segment!.softMs).toBe(1_800_000);
    expect(nodePlatform({ EDGEMIND_SEGMENT_SOFT_SEC: "90" }).segment!.softMs).toBe(90_000); // old name still read
    // Neon URLs use the HTTP driver (443); anything else node-postgres (constructing either opens no connection)
    expect(nodeDatabase({})("postgresql://u:p@ep-x-123.us-east-2.aws.neon.tech/db?sslmode=require")).toBeTruthy();
    expect(nodeDatabase({})("postgres://u:p@127.0.0.1:5432/db")).toBeTruthy();
  });
});
