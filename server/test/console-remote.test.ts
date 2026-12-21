import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Harness, callsReply, textReply } from "./harness";
import { S3Mock } from "./s3-mock";
import { TestClient } from "./helpers";
import { normalizeRemoteUrl } from "../src/console/remote";
import { rewriteWellKnown } from "../src/a2a/server";

/**
 * `local` runs the 主控臺; `remote` is another deployment reached at https://remote.test through its legacy EdgeMind
 * Agent API (/api/agent-api/v1), kept alongside A2A. Its A2A server starts off, as on a fresh deployment.
 */
const s3 = new S3Mock();
const remote = new Harness({ deps: { s3Fetch: s3.fetch } });
const local = new Harness({ deps: { s3Fetch: s3.fetch } });
local.routes.push(async (url, init) => {
  if (url.host !== "remote.test") return undefined;
  const req = rewriteWellKnown(new Request(url.toString(), { method: init.method, headers: init.headers, body: init.body as BodyInit | undefined }));
  return remote.app().request(req, undefined, remote.env);
});
beforeAll(async () => {
  await remote.setup();
  await local.setup();
});
afterAll(async () => {
  await local.teardown();
  await remote.teardown();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | null | false>, what: string, tries = 150): Promise<T> {
  for (let i = 0; i < tries; i++) {
    await local.client().post("/console/advance");
    const v = await fn();
    if (v) return v as T;
    await sleep(40);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const api = (token: string) => {
  const c = new TestClient(remote.app(), remote.env);
  return (method: string, path: string, body?: unknown) => c.req(method, `/agent-api/v1${path}`, body, { headers: { authorization: `Bearer ${token}` } });
};

let token = "";
let agentId = "";

const rpc = (tok: string, method: string, params: unknown) => new TestClient(remote.app(), remote.env)
  .req("POST", "/a2a", { jsonrpc: "2.0", id: 1, method, params }, { headers: { authorization: `Bearer ${tok}`, "a2a-version": "1.0" } });

describe("Agent API (remote side)", () => {
  it("issues tokens shown once, authenticates with them and can revoke them", async () => {
    const owner = remote.client();
    const r = await owner.post("/settings/agent-api/tokens", { name: "主控臺 A" });
    expect(r.status).toBe(201);
    token = r.body.token;
    expect(token).toMatch(/^em_/);
    expect((await owner.get("/settings/agent-api/tokens")).body.tokens[0]).toMatchObject({ name: "主控臺 A", preview: `em_…${token.slice(-4)}` });
    expect(JSON.stringify((await owner.get("/settings/agent-api/tokens")).body)).not.toContain(token);
    // no cookie, no CSRF: the bearer token is the only credential
    expect((await api("em_wrong")("GET", "/info")).status).toBe(401);
    const info = await api(token)("GET", "/info");
    expect(info.status).toBe(200);
    expect(info.body).toMatchObject({ app: "EdgeMind", apiVersion: 1 });
    // a revoked token stops working
    const t2 = (await owner.post("/settings/agent-api/tokens", {})).body;
    expect((await owner.req("DELETE", `/settings/agent-api/tokens/${t2.id}`)).status).toBe(200);
    expect((await api(t2.token)("GET", "/info")).status).toBe(401);
  });

  it("shares its tokens with A2A: same table, same em_ token, both token routes", async () => {
    const owner = remote.client();
    // /settings/agent-api/tokens is an alias of /settings/a2a/tokens (older frontends)
    const viaA2A = (await owner.get("/settings/a2a/tokens")).body.tokens.map((t: any) => t.id);
    const viaApi = (await owner.get("/settings/agent-api/tokens")).body.tokens.map((t: any) => t.id);
    expect(viaApi).toEqual(viaA2A);
    const made = (await owner.post("/settings/a2a/tokens", { name: "兩邊都用" })).body;
    expect((await owner.get("/settings/agent-api/tokens")).body.tokens.some((t: any) => t.id === made.id)).toBe(true);
    // A2A is off by default, the Agent API on: both are independent settings
    const s = (await owner.get("/settings/a2a")).body;
    expect(s).toMatchObject({ enabled: false, agentApiEnabled: true });
    expect(s.endpoints.agentApi).toContain("/api/agent-api/v1");
    expect((await api(made.token)("GET", "/info")).status).toBe(200);
    expect((await rpc(made.token, "ListTasks", {})).status).toBe(404);
    expect((await owner.req("PUT", "/settings/a2a", { enabled: true })).status).toBe(200);
    // one token, both protocols
    expect((await api(made.token)("GET", "/info")).status).toBe(200);
    const l = await rpc(made.token, "ListTasks", {});
    expect(l.status).toBe(200);
    expect(l.body.result.tasks).toBeInstanceOf(Array);
    // revoked through the legacy alias: refused by both
    expect((await owner.req("DELETE", `/settings/agent-api/tokens/${made.id}`)).status).toBe(200);
    expect((await api(made.token)("GET", "/info")).status).toBe(401);
    expect((await rpc(made.token, "ListTasks", {})).status).toBe(401);
    expect((await owner.req("PUT", "/settings/a2a", { enabled: false })).status).toBe(200);
  });

  it("only exposes conversations the API opened", async () => {
    remote.script.push(textReply("owner chat"));
    const own = await remote.chat({ content: "私人對話" });
    const ownConv = (own.events.find((e: any) => e.type === "run") as any).conversationId;
    const ownRun = (own.events.find((e: any) => e.type === "run") as any).runId;
    const call = api(token);
    expect((await call("POST", "/runs", { prompt: "插話", conversationId: ownConv })).status).toBe(404);
    expect((await call("GET", `/runs/${ownRun}`)).status).toBe(404);
    // API conversations are titled and hidden from nothing (the owner can read them), but marked as API-origin
    remote.script.push(textReply("API 回覆"));
    const r = await call("POST", "/runs", { prompt: "你好", title: "[遠端] 測試" });
    expect(r.status).toBe(201);
    let st: any;
    for (let i = 0; i < 100; i++) {
      st = (await call("GET", `/runs/${r.body.runId}`)).body;
      if (st.status === "completed") break;
      await sleep(30);
    }
    expect(st).toMatchObject({ status: "completed", finalText: "API 回覆" });
  });
});

describe("remote agents (console side)", () => {
  it("normalizes and validates the remote URL", () => {
    expect(normalizeRemoteUrl("https://x.example.com/api/")).toBe("https://x.example.com");
    expect(normalizeRemoteUrl("http://localhost:8787")).toBe("http://localhost:8787");
    expect(() => normalizeRemoteUrl("http://x.example.com")).toThrow("https");
    expect(() => normalizeRemoteUrl("https://u:p@x.example.com")).toThrow("帳號密碼");
  });

  it("verifies the token on save and stores it encrypted", async () => {
    const c = local.client();
    const bad = await c.post("/agents", { name: "遠端研究員", kind: "remote", remoteUrl: "https://remote.test", remoteToken: "em_nope" });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toContain("EdgeMind Agent API");
    const badLegacy = await c.post("/agents", { name: "遠端研究員", kind: "remote", remoteProtocol: "edgemind", remoteUrl: "https://remote.test", remoteToken: "em_nope" });
    expect(badLegacy.body.message).toContain("無法使用遠端 Agent API");
    // auto (no protocol given): the remote has no Agent Card (A2A off), so it falls back to the Agent API
    const ok = await c.post("/agents", { name: "遠端研究員", kind: "remote", remoteUrl: "https://remote.test/", remoteToken: token, description: "在另一台" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body).toMatchObject({ kind: "remote", remoteProtocol: "edgemind", remoteUrl: "https://remote.test", remoteTokenPreview: `em_…${token.slice(-4)}`, projectId: null, remoteProjectId: null, a2aInterface: null });
    expect(JSON.stringify(ok.body)).not.toContain(token);
    agentId = ok.body.id;
    const raw = await local.t.database.query<{ remote_token_enc: string }>("SELECT remote_token_enc FROM agents WHERE id = $1", [agentId]);
    expect(raw[0].remote_token_enc).not.toContain(token);
    // toggling does not re-verify the connection
    expect((await c.req("PATCH", `/agents/${agentId}`, { enabled: true })).status).toBe(200);
  });

  it("runs a task on the remote deployment and collects its result", async () => {
    const c = local.client();
    remote.script.push(textReply("遠端的研究結果"));
    const t = (await c.post("/agent-tasks", { agentId, title: "遠端研究", prompt: "查一下" })).body;
    const done = await until(async () => {
      const x = (await c.get("/agent-tasks")).body.tasks.find((y: any) => y.id === t.id);
      return x.status === "done" ? x : null;
    }, "remote task done");
    expect(done).toMatchObject({ result: "遠端的研究結果", runId: null, conversationId: null });
    expect(done.remoteRunId).toBeTruthy();
    // the remote received the agent's role and the task
    const prompt = remote.llmBodies[remote.llmBodies.length - 1].messages.filter((m: any) => m.role === "user").pop().content;
    expect(JSON.stringify(prompt)).toContain("遠端研究員");
  });

  it("shows remote approvals in the inbox and decides them through the Agent API", async () => {
    const c = local.client();
    // the remote's default permission mode asks before memory_save
    remote.script.push(callsReply([{ id: "m1", name: "memory_save", args: { content: "遠端記憶" } }]), textReply("記好了"));
    const t = (await c.post("/agent-tasks", { agentId, title: "遠端記憶", prompt: "記住" })).body;
    const item = await until(async () => (await c.get("/console/overview")).body.inbox.find((i: any) => i.remote && i.agentId === agentId), "remote approval");
    expect(item).toMatchObject({ toolName: "memory_save", remote: true });
    const r = await c.post("/console/remote-approvals", { agentId, runId: item.runId, toolCallId: item.toolCallId, decision: "allow_once" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const done = await until(async () => {
      const x = (await c.get("/agent-tasks")).body.tasks.find((y: any) => y.id === t.id);
      return x.status === "done" ? x : null;
    }, "approved remote task");
    expect(done.result).toBe("記好了");
  });

  it("lets a remote agent take part in a group chat, continuing its remote thread", async () => {
    const c = local.client();
    const g = (await c.post("/groups", { title: "跨部署", memberIds: [agentId], mode: "mention" })).body;
    remote.script.push(textReply("遠端第一次"));
    await c.post(`/groups/${g.id}/messages`, { text: "@遠端研究員 你好" });
    await until(async () => (await c.get(`/groups/${g.id}`)).body.turn?.status === "done", "first remote turn");
    remote.script.push(textReply("遠端第二次"));
    await c.post(`/groups/${g.id}/messages`, { text: "再說一次" });
    const st = await until(async () => {
      const s = (await c.get(`/groups/${g.id}`)).body;
      return s.turn?.status === "done" && s.messages.length === 4 ? s : null;
    }, "second remote turn");
    expect(st.messages.filter((m: any) => m.senderType === "agent").map((m: any) => m.text)).toEqual(["遠端第一次", "遠端第二次"]);
    // the second turn continued the same remote conversation (2 user messages in its history)
    const last = remote.llmBodies[remote.llmBodies.length - 1];
    expect(last.messages.filter((m: any) => m.role === "user")).toHaveLength(2);
  });
});

describe("both protocols side by side", () => {
  it("keeps an existing EdgeMind Agent API agent on the Agent API after the remote turns A2A on", async () => {
    const c = local.client();
    const owner = remote.client();
    expect((await owner.req("PUT", "/settings/a2a", { enabled: true })).status).toBe(200);
    // an edit that does not ask for a protocol keeps it (and re-verifies over the Agent API)
    const e = await c.req("PATCH", `/agents/${agentId}`, { remoteUrl: "https://remote.test", description: "仍走舊 API" });
    expect(e.status, JSON.stringify(e.body)).toBe(200);
    expect(e.body).toMatchObject({ remoteProtocol: "edgemind", a2aInterface: null });
    remote.script.push(textReply("舊協定的結果"));
    const t = (await c.post("/agent-tasks", { agentId, title: "舊協定", prompt: "還在嗎" })).body;
    const done = await until(async () => {
      const x = (await c.get("/agent-tasks")).body.tasks.find((y: any) => y.id === t.id);
      return x.status === "done" ? x : null;
    }, "legacy task after A2A on");
    expect(done.result).toBe("舊協定的結果");
    // the run went through the Agent API (its conversation is agent-api's), and the card was never read for it
    const conv = await remote.t.database.query<{ origin: string }>("SELECT origin FROM conversations WHERE id = $1", [done.remoteConversationId]);
    expect(conv[0].origin).toBe("agent-api");
    const row = await local.t.database.query<{ remote_protocol: string; a2a_interface: unknown }>("SELECT remote_protocol, a2a_interface FROM agents WHERE id = $1", [agentId]);
    expect(row[0]).toMatchObject({ remote_protocol: "edgemind", a2a_interface: null });
  });

  it("treats a remote row saved before the protocol column as EdgeMind Agent API", async () => {
    const c = local.client();
    await local.t.database.query("UPDATE agents SET remote_protocol = NULL WHERE id = $1", [agentId]);
    expect((await c.get("/agents")).body.agents.find((a: any) => a.id === agentId).remoteProtocol).toBe("edgemind");
    remote.script.push(textReply("沒有欄位也照舊"));
    const t = (await c.post("/agent-tasks", { agentId, title: "舊資料列", prompt: "測試" })).body;
    const done = await until(async () => {
      const x = (await c.get("/agent-tasks")).body.tasks.find((y: any) => y.id === t.id);
      return x.status === "done" ? x : null;
    }, "null-protocol task");
    expect(done.result).toBe("沒有欄位也照舊");
    const row = await local.t.database.query<{ a2a_interface: unknown }>("SELECT a2a_interface FROM agents WHERE id = $1", [agentId]);
    expect(row[0].a2a_interface).toBeNull();
    await local.t.database.query("UPDATE agents SET remote_protocol = 'edgemind' WHERE id = $1", [agentId]);
  });

  it("auto-detects A2A when the remote serves an Agent Card, and honours an explicit protocol", async () => {
    const c = local.client();
    const auto = await c.post("/agents", { name: "遠端A2A", kind: "remote", remoteUrl: "https://remote.test", remoteToken: token });
    expect(auto.status, JSON.stringify(auto.body)).toBe(201);
    expect(auto.body).toMatchObject({ remoteProtocol: "a2a", remoteProjectId: null });
    expect(auto.body.a2aInterface).toMatchObject({ binding: "JSONRPC", version: "1.0" });
    const legacy = await c.post("/agents", { name: "遠端舊API", kind: "remote", remoteProtocol: "edgemind", remoteUrl: "https://remote.test", remoteToken: token });
    expect(legacy.status, JSON.stringify(legacy.body)).toBe(201);
    expect(legacy.body).toMatchObject({ remoteProtocol: "edgemind", a2aInterface: null });
    // switching the protocol re-verifies and rewrites the columns
    const sw = await c.req("PATCH", `/agents/${legacy.body.id}`, { remoteProtocol: "a2a" });
    expect(sw.status, JSON.stringify(sw.body)).toBe(200);
    expect(sw.body).toMatchObject({ remoteProtocol: "a2a" });
    expect(sw.body.a2aInterface).toBeTruthy();
    const back = await c.req("PATCH", `/agents/${legacy.body.id}`, { remoteProtocol: "edgemind" });
    expect(back.body).toMatchObject({ remoteProtocol: "edgemind", a2aInterface: null, a2aCard: null });
    expect((await c.req("PATCH", `/agents/${legacy.body.id}`, { remoteProtocol: "smtp" })).status).toBe(400);
    remote.script.push(textReply("A2A 的結果"));
    const t = (await c.post("/agent-tasks", { agentId: auto.body.id, title: "A2A", prompt: "走新協定" })).body;
    const done = await until(async () => {
      const x = (await c.get("/agent-tasks")).body.tasks.find((y: any) => y.id === t.id);
      return x.status === "done" ? x : null;
    }, "a2a task");
    expect(done.result).toBe("A2A 的結果");
    const conv = await remote.t.database.query<{ origin: string }>("SELECT origin FROM conversations WHERE id = $1", [done.remoteConversationId]);
    expect(conv[0].origin).toBe("a2a");
    await c.req("DELETE", `/agents/${auto.body.id}`);
    await c.req("DELETE", `/agents/${legacy.body.id}`);
  });

  it("sends Agent API runs to the remote project chosen, and checks it exists", async () => {
    const c = local.client();
    const proj = (await remote.client().post("/projects", { name: "遠端專案" })).body.id;
    const bad = await c.req("PATCH", `/agents/${agentId}`, { remoteProjectId: "00000000-0000-4000-8000-000000000000" });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toContain("遠端沒有這個專案 ID");
    const ok = await c.req("PATCH", `/agents/${agentId}`, { remoteProjectId: proj });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ remoteProtocol: "edgemind", remoteProjectId: proj });
    remote.script.push(textReply("在專案裡"));
    const t = (await c.post("/agent-tasks", { agentId, title: "專案任務", prompt: "做" })).body;
    const done = await until(async () => {
      const x = (await c.get("/agent-tasks")).body.tasks.find((y: any) => y.id === t.id);
      return x.status === "done" ? x : null;
    }, "project task");
    const conv = await remote.t.database.query<{ project_id: string }>("SELECT project_id FROM conversations WHERE id = $1", [done.remoteConversationId]);
    expect(conv[0].project_id).toBe(proj);
    expect((await c.req("PATCH", `/agents/${agentId}`, { remoteProjectId: null })).body.remoteProjectId).toBeNull();
  });

  it("turns the Agent API off independently of A2A", async () => {
    const owner = remote.client();
    const s = await owner.req("PUT", "/settings/a2a", { agentApiEnabled: false });
    expect(s.body).toMatchObject({ enabled: true, agentApiEnabled: false });
    const r = await api(token)("GET", "/info");
    expect(r.status).toBe(404);
    expect((await api(token)("POST", "/runs", { prompt: "x" })).status).toBe(404);
    // A2A keeps working with the same token
    expect((await rpc(token, "ListTasks", {})).status).toBe(200);
    // a console can no longer save an Agent API agent against it
    const c = local.client();
    expect((await c.req("PATCH", `/agents/${agentId}`, { remoteUrl: "https://remote.test" })).status).toBe(400);
    expect((await owner.req("PUT", "/settings/a2a", { agentApiEnabled: true, enabled: false })).body).toMatchObject({ enabled: false, agentApiEnabled: true });
    expect((await api(token)("GET", "/info")).status).toBe(200);
  });
});
