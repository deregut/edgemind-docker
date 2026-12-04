/** stdio MCP servers (Node / Docker platform): process pool, JSON-RPC over stdio, env isolation, API gating. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { Harness } from "./harness";
import { TestClient } from "./helpers";
import { createStdioLauncher } from "../src/mcp/stdio";
import { mcpTool, setStdioMcpLauncher, stdioMcpAvailable } from "../src/mcp/service";
import { mcpServers, mcpTools } from "../src/db/schema";
import type { Platform } from "../src/context";

const FIXTURE = fileURLToPath(new URL("./fixtures/mcp-stdio-server.mjs", import.meta.url));
const spec = (env: Record<string, string> = {}) => ({ id: "11111111-1111-4111-8111-111111111111", command: process.execPath, args: [FIXTURE], env });

describe("stdio launcher", () => {
  it("initializes once, reuses the process, answers server pings, ignores non-JSON stdout, restarts on config change", async () => {
    const l = createStdioLauncher();
    try {
      const s = l.open(spec());
      const { init, tools } = await s.initAndList();
      expect(init.serverInfo).toMatchObject({ name: "stdio-fixture" });
      expect(init.instructions).toBe("Fixture over stdio");
      expect(tools.map((t) => t.name)).toEqual(["echo", "env", "fail"]);
      const a = await s.callTool("echo", { text: "hi" });
      expect(a.content[0].text).toMatch(/^echo:hi \(initialized=true, pid=\d+\)$/);
      const pid1 = /pid=(\d+)/.exec(a.content[0].text)![1];
      // a second session on the same server shares the process (no re-spawn, no re-initialize)
      const b = await l.open(spec()).callTool("echo", { text: "again" });
      expect(/pid=(\d+)/.exec(b.content[0].text)![1]).toBe(pid1);
      expect(l.size()).toBe(1);
      // different env → new process
      const c = await l.open(spec({ X: "1" })).callTool("echo", { text: "x" });
      expect(/pid=(\d+)/.exec(c.content[0].text)![1]).not.toBe(pid1);
      expect(l.size()).toBe(1);
      await expect(l.open(spec({ X: "1" })).callTool("nope", {})).rejects.toThrow(/Unknown tool/);
    } finally {
      l.disposeAll();
    }
  });

  it("only the configured env reaches the process; a missing command fails cleanly", async () => {
    process.env.JWT_SECRET_LEAK_CHECK = "should-not-leak";
    const l = createStdioLauncher();
    try {
      const r = await l.open(spec({ FOO: "bar" })).callTool("env", {});
      const env = JSON.parse(r.content[0].text);
      expect(env.FOO).toBe("bar");
      expect(env.JWT_SECRET_LEAK_CHECK).toBeUndefined();
      for (const k of ["DATABASE_URL", "ENCRYPTION_KEY", "JWT_SECRET", "S3_SECRET_ACCESS_KEY"]) expect(env[k]).toBeUndefined();
      expect(Object.keys(env).sort()).toEqual(expect.arrayContaining(["FOO", "HOME", "LANG", "PATH"]));
      await expect(l.open({ ...spec(), id: "22222222-2222-4222-8222-222222222222", command: "/nonexistent/mcp-binary" }, { timeoutMs: 5000 }).initialize()).rejects.toThrow(/無法啟動|已結束/);
    } finally {
      delete process.env.JWT_SECRET_LEAK_CHECK;
      l.disposeAll();
    }
  });
});

describe("stdio MCP servers API", () => {
  const h = new Harness();
  const node: Platform = { name: "node", features: { stdioMcp: true } };
  let client: TestClient;
  const launcher = createStdioLauncher();
  beforeAll(async () => {
    await h.setup();
    setStdioMcpLauncher(launcher);
    client = new TestClient(h.app(node), h.env);
    client.cookies = h.cookies;
  });
  afterAll(async () => {
    setStdioMcpLauncher(null);
    await h.teardown();
  });

  it("is rejected where the platform has no stdio support", async () => {
    expect(stdioMcpAvailable()).toBe(true);
    const r = await h.client().post("/mcp/servers", { name: "Local", transport: "stdio", command: process.execPath, args: [FIXTURE] });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/Node／Docker/);
    const st = await h.client().get("/status");
    expect(st.body.features).toEqual({ localExec: false, stdioMcp: false });
  });

  it("create → sync tools → env kept secret → tool call through the agent tool → edit → switching transport stops the process", async () => {
    const st = await client.get("/status");
    expect(st.body).toMatchObject({ platform: "node", features: { stdioMcp: true } });

    const r = await client.post("/mcp/servers", { name: "Local FS", transport: "stdio", command: process.execPath, args: [FIXTURE], env: { API_TOKEN: "tok-123" } });
    expect(r.status).toBe(201);
    expect(r.body.error).toBeUndefined();
    expect(r.body.tools.map((t: any) => t.name)).toEqual(["echo", "env", "fail"]);
    const s = r.body.server;
    expect(s).toMatchObject({ transport: "stdio", stdio: { command: process.execPath, args: [FIXTURE] }, envNames: ["API_TOKEN"], authType: "none", authStatus: "configured" });
    expect(JSON.stringify(s)).not.toContain("tok-123");
    expect(s.url).toBe(`stdio:${process.execPath}`);

    const [row] = await h.t.database.db.select().from(mcpServers).where(eq(mcpServers.id, s.id));
    const [envTool] = await h.t.database.db.select().from(mcpTools).where(eq(mcpTools.name, "env"));
    const t = mcpTool(row, envTool);
    expect(t.name).toBe("mcp__local_fs__env");
    const out = JSON.parse(String(await t.execute({}, { database: h.t.database, encKey: new Uint8Array(Buffer.alloc(32, 7)), fetch: h.fetch, signal: new AbortController().signal } as any)));
    expect(out.API_TOKEN).toBe("tok-123");
    expect(out.DATABASE_URL).toBeUndefined();
    expect(launcher.size()).toBe(1);
    const [failTool] = await h.t.database.db.select().from(mcpTools).where(eq(mcpTools.name, "fail"));
    await expect(mcpTool(row, failTool).execute({}, { database: h.t.database, encKey: new Uint8Array(Buffer.alloc(32, 7)), fetch: h.fetch, signal: new AbortController().signal } as any)).rejects.toThrow("boom");

    // edit args only; env kept
    const p = await client.req("PATCH", `/mcp/servers/${s.id}`, { args: [FIXTURE, "--flag"] });
    expect(p.status).toBe(200);
    expect(p.body.stdio.args).toEqual([FIXTURE, "--flag"]);
    expect(p.body.envNames).toEqual(["API_TOKEN"]);
    const sync = await client.post(`/mcp/servers/${s.id}/sync`);
    expect(sync.body.error).toBeUndefined();

    // invalid input
    expect((await client.post("/mcp/servers", { name: "Bad", transport: "stdio", command: "" })).status).toBe(400);
    expect((await client.post("/mcp/servers", { name: "Bad", transport: "stdio", command: "x", env: { "BAD-NAME": "1" } })).status).toBe(400);

    // switch to a remote URL: stdio config + env cleared
    expect(launcher.size()).toBe(1);
    const sw = await client.req("PATCH", `/mcp/servers/${s.id}`, { transport: "streamable_http", url: "https://mcp.example/mcp" });
    expect(sw.status).toBe(200);
    expect(sw.body).toMatchObject({ transport: "streamable_http", stdio: null, envNames: [], url: "https://mcp.example/mcp" });
    expect(launcher.size()).toBe(0); // reconfiguring stops the process

    expect((await client.req("DELETE", `/mcp/servers/${s.id}`)).status).toBe(200);
  });
});
