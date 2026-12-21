import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Harness, callsReply, textReply } from "./harness";
import { S3Mock } from "./s3-mock";
import { TestClient } from "./helpers";
import { rewriteWellKnown } from "../src/a2a/server";
import { chooseAuth, chooseInterface, normalizeAgentUrl } from "../src/a2a/client";

/**
 * `remote`: an EdgeMind deployment serving A2A at https://remote.test. `local`: the 主控臺, which also reaches two
 * agents that are not EdgeMind (in-test mocks written from the spec): a v0.3 JSON-RPC agent and a v1.0 HTTP+JSON one.
 */
const s3 = new S3Mock();
const remote = new Harness({ deps: { s3Fetch: s3.fetch } });
const local = new Harness({ deps: { s3Fetch: s3.fetch } });

async function toRemote(url: URL, init: RequestInit) {
  const req = rewriteWellKnown(new Request(url.toString(), { method: init.method, headers: init.headers, body: init.body as BodyInit | undefined }));
  return remote.app().request(req, undefined, remote.env);
}
local.routes.push(async (url, init) => (url.host === "remote.test" ? toRemote(url, init) : undefined));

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

let token = "";
let projectId = "";
const remoteReq = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await toRemote(new URL(`https://remote.test${path}`), {
    method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, headers: res.headers };
};
const rpc = (method: string, params: unknown, version: string | null = "1.0", tok = token) =>
  remoteReq("POST", "/api/a2a", { jsonrpc: "2.0", id: 7, method, params }, { authorization: `Bearer ${tok}`, ...(version ? { "a2a-version": version } : {}) });
const msg = (text: string, extra: Record<string, unknown> = {}) => ({ message: { messageId: crypto.randomUUID(), role: "ROLE_USER", parts: [{ text }], ...extra } });
async function poll(id: string, want: (t: any) => boolean) {
  for (let i = 0; i < 150; i++) {
    const r = await rpc("GetTask", { id });
    if (want(r.body.result)) return r.body.result;
    await sleep(30);
  }
  throw new Error("task did not settle");
}

describe("A2A server", () => {
  it("is off until the owner turns it on", async () => {
    expect((await remoteReq("GET", "/.well-known/agent-card.json")).status).toBe(404);
    expect((await rpc("GetTask", { id: "x" })).status).toBe(404);
  });

  it("serves an Agent Card readable by v1.0 and v0.3 clients", async () => {
    const owner = remote.client();
    projectId = (await owner.post("/projects", { name: "研究", description: "做研究的專案" })).body.id;
    const s = await owner.req("PUT", "/settings/a2a", { enabled: true, name: "遠端 EdgeMind" });
    expect(s.status).toBe(200);
    expect(s.body.endpoints.card).toContain("/.well-known/agent-card.json");
    const r = await remoteReq("GET", "/.well-known/agent-card.json");
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toContain("max-age");
    expect(r.headers.get("etag")).toBeTruthy();
    const card = r.body;
    expect(card).toMatchObject({ name: "遠端 EdgeMind", capabilities: { streaming: false, pushNotifications: false } });
    expect(card.supportedInterfaces).toEqual([
      { url: "https://remote.test/api/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
      { url: "https://remote.test/api/a2a/rest", protocolBinding: "HTTP+JSON", protocolVersion: "1.0" },
      { url: "https://remote.test/api/a2a", protocolBinding: "JSONRPC", protocolVersion: "0.3" },
    ]);
    expect(card).toMatchObject({ url: "https://remote.test/api/a2a", preferredTransport: "JSONRPC", protocolVersion: "0.3.0" });
    expect(card.skills.map((x: any) => x.id)).toEqual(["general", projectId]);
    for (const k of ["name", "description", "version", "defaultInputModes", "defaultOutputModes", "skills", "capabilities"]) expect(card[k]).toBeTruthy();
    // both dialects' clients find bearer auth in it
    expect(chooseAuth(card).auth).toEqual({ type: "bearer" });
    expect(chooseAuth({ securitySchemes: card.securitySchemes, security: card.security }).auth.type).toBe("bearer");
    expect(chooseInterface(card)).toMatchObject({ binding: "JSONRPC", version: "1.0" });
    expect(chooseInterface({ url: card.url, preferredTransport: "JSONRPC", protocolVersion: "0.3.0" })).toMatchObject({ version: "0.3" });
    expect((await remoteReq("GET", "/.well-known/agent-card.json", undefined, { "if-none-match": r.headers.get("etag")! })).status).toBe(304);
  });

  it("authenticates with revocable bearer tokens", async () => {
    const owner = remote.client();
    token = (await owner.post("/settings/a2a/tokens", { name: "主控臺" })).body.token;
    expect(token).toMatch(/^em_/);
    const none = await remoteReq("POST", "/api/a2a", { jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "x" } });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toContain("Bearer");
    expect((await rpc("GetTask", { id: "x" }, "1.0", "em_wrong")).status).toBe(401);
    const t2 = (await owner.post("/settings/a2a/tokens", {})).body;
    expect((await owner.req("DELETE", `/settings/a2a/tokens/${t2.id}`)).status).toBe(200);
    expect((await rpc("GetTask", { id: "x" }, "1.0", t2.token)).status).toBe(401);
    expect((await rpc("GetTask", { id: "x" })).body.error.code).toBe(-32001);
  });

  it("v1.0 JSON-RPC: SendMessage returns at once, GetTask polls to the artifact, contexts continue", async () => {
    remote.script.push(textReply("第一個答案"));
    const r = await rpc("SendMessage", { ...msg("你好"), configuration: { returnImmediately: true } });
    expect(r.status).toBe(200);
    const t = r.body.result.task;
    expect(t.id).toBeTruthy();
    expect(t.contextId).toBeTruthy();
    expect(["TASK_STATE_SUBMITTED", "TASK_STATE_WORKING", "TASK_STATE_COMPLETED"]).toContain(t.status.state);
    const done = await poll(t.id, (x) => x.status.state === "TASK_STATE_COMPLETED");
    expect(done.artifacts[0].parts[0]).toEqual({ text: "第一個答案" });
    // a new task in the same context sees the history
    remote.script.push(textReply("第二個答案"));
    const r2 = await rpc("SendMessage", { ...msg("再一次", { contextId: t.contextId }), configuration: { returnImmediately: true } });
    expect(r2.body.result.task.contextId).toBe(t.contextId);
    expect(r2.body.result.task.id).not.toBe(t.id);
    await poll(r2.body.result.task.id, (x) => x.status.state === "TASK_STATE_COMPLETED");
    expect(remote.llmBodies[remote.llmBodies.length - 1].messages.filter((m: any) => m.role === "user")).toHaveLength(2);
    // errors the spec names
    expect((await rpc("SendMessage", msg("x", { taskId: t.id }))).body.error.code).toBe(-32004); // terminal task
    expect((await rpc("SendMessage", msg("x", { taskId: t.id, contextId: crypto.randomUUID() }))).body.error.code).toBe(-32602);
    expect((await rpc("SendMessage", msg("x", { contextId: crypto.randomUUID() }))).body.error.code).toBe(-32602);
    expect((await rpc("CancelTask", { id: t.id })).body.error.code).toBe(-32002);
    expect((await rpc("SendStreamingMessage", msg("x"))).body.error.code).toBe(-32004);
    expect((await rpc("CreateTaskPushNotificationConfig", { taskId: t.id, url: "https://x" })).body.error.code).toBe(-32003);
    expect((await rpc("GetExtendedAgentCard", {})).body.error.code).toBe(-32004);
    expect((await rpc("Nope", {})).body.error.code).toBe(-32601);
    expect((await rpc("GetTask", { id: t.id }, "2.0")).body.error.code).toBe(-32009);
    const parse = await toRemote(new URL("https://remote.test/api/a2a"), { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{oops" });
    expect((await parse.json()).error.code).toBe(-32700);
    const err = (await rpc("GetTask", { id: crypto.randomUUID() })).body.error;
    expect(err).toMatchObject({ code: -32001, data: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TASK_NOT_FOUND", domain: "a2a-protocol.org" }] });
  });

  it("v1.0 ListTasks: newest first, cursor pages, filters", async () => {
    const all = (await rpc("ListTasks", {})).body.result;
    expect(all.totalSize).toBeGreaterThanOrEqual(2);
    expect(all.nextPageToken).toBe("");
    expect(all.tasks[0].artifacts).toBeUndefined();
    const p1 = (await rpc("ListTasks", { pageSize: 1, includeArtifacts: true })).body.result;
    expect(p1.tasks).toHaveLength(1);
    expect(p1.tasks[0].artifacts).toBeTruthy();
    expect(p1.nextPageToken).not.toBe("");
    const p2 = (await rpc("ListTasks", { pageSize: 1, pageToken: p1.nextPageToken })).body.result;
    expect(p2.tasks[0].id).not.toBe(p1.tasks[0].id);
    expect((await rpc("ListTasks", { status: "TASK_STATE_WORKING" })).body.result.tasks).toHaveLength(0);
  });

  it("v0.3 JSON-RPC: no version header, lower-case states, kind discriminators, blocking", async () => {
    remote.script.push(textReply("零點三"));
    const r = await rpc("message/send", { message: { kind: "message", messageId: "m1", role: "user", parts: [{ kind: "text", text: "hi" }] }, configuration: { blocking: true } }, null);
    const t = r.body.result;
    expect(t).toMatchObject({ kind: "task", status: { state: "completed" } });
    expect(t.artifacts[0].parts[0]).toEqual({ kind: "text", text: "零點三" });
    expect((await rpc("tasks/get", { id: t.id }, null)).body.result).toMatchObject({ kind: "task", id: t.id });
    expect((await rpc("SendMessage", msg("x"), "0.3")).body.error.code).toBe(-32601); // 1.0 name under a 0.3 header
  });

  it("HTTP+JSON binding: message:send, tasks/{id}, google.rpc.Status errors", async () => {
    const h = { authorization: `Bearer ${token}`, "a2a-version": "1.0" };
    remote.script.push(textReply("REST 答案"));
    const r = await remoteReq("POST", "/api/a2a/rest/message:send", { ...msg("rest", { metadata: { skillId: projectId } }), configuration: { returnImmediately: true } }, h);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/a2a+json");
    const id = r.body.task.id;
    let t: any;
    for (let i = 0; i < 150; i++) {
      t = (await remoteReq("GET", `/api/a2a/rest/tasks/${id}`, undefined, h)).body;
      if (t.status.state === "TASK_STATE_COMPLETED") break;
      await sleep(30);
    }
    expect(t.artifacts[0].parts[0].text).toBe("REST 答案");
    // the skill picked the project
    const conv = await remote.t.database.query<{ project_id: string }>("SELECT project_id FROM conversations WHERE id = $1", [t.contextId]);
    expect(conv[0].project_id).toBe(projectId);
    const nf = await remoteReq("GET", `/api/a2a/rest/tasks/${crypto.randomUUID()}`, undefined, h);
    expect(nf.status).toBe(404);
    expect(nf.body.error).toMatchObject({ code: 404, status: "NOT_FOUND", details: [{ reason: "TASK_NOT_FOUND" }] });
    expect((await remoteReq("POST", `/api/a2a/rest/tasks/${id}:cancel`, {}, h)).body.error.details[0].reason).toBe("TASK_NOT_CANCELABLE");
    expect((await remoteReq("POST", "/api/a2a/rest/message:send", msg("x", { metadata: { skillId: "nope" } }), h)).status).toBe(400);
  });

  it("never exposes the owner's own conversations", async () => {
    remote.script.push(textReply("owner chat"));
    const own = await remote.chat({ content: "私人對話" });
    const run = own.events.find((e: any) => e.type === "run") as any;
    expect((await rpc("GetTask", { id: run.runId })).body.error.code).toBe(-32001);
    expect((await rpc("SendMessage", msg("插話", { contextId: run.conversationId }))).body.error.code).toBe(-32602);
    expect((await rpc("ListTasks", { contextId: run.conversationId })).body.result.tasks).toHaveLength(0);
  });

  it("puts tool approvals in TASK_STATE_INPUT_REQUIRED and takes the answer as a message", async () => {
    remote.script.push(callsReply([{ id: "m1", name: "memory_save", args: { content: "記這個" } }]), textReply("記好了"));
    const t = (await rpc("SendMessage", { ...msg("記住"), configuration: { returnImmediately: true } })).body.result.task;
    const wait = await poll(t.id, (x) => x.status.state === "TASK_STATE_INPUT_REQUIRED");
    const parts = wait.status.message.parts;
    expect(parts[0].text).toContain("memory_save");
    expect(parts[1].data.approvals[0]).toMatchObject({ toolCallId: "m1", toolName: "memory_save", kind: "approval" });
    expect((await rpc("SendMessage", msg("隨便說說", { taskId: t.id }))).body.error.code).toBe(-32602); // not a decision
    const r = await rpc("SendMessage", msg("approve", { taskId: t.id, contextId: t.contextId }));
    expect(r.body.result.task.id).toBe(t.id);
    const done = await poll(t.id, (x) => x.status.state === "TASK_STATE_COMPLETED");
    expect(done.artifacts[0].parts[0].text).toBe("記好了");
  });

  it("answers ask_user questions with the message text", async () => {
    remote.script.push(callsReply([{ id: "q1", name: "ask_user", args: { question: "要哪個顏色？", choices: ["紅", "藍"] } }]), textReply("好，藍色"));
    const t = (await rpc("SendMessage", { ...msg("幫我選"), configuration: { returnImmediately: true } })).body.result.task;
    const wait = await poll(t.id, (x) => x.status.state === "TASK_STATE_INPUT_REQUIRED");
    expect(wait.status.message.parts[0].text).toContain("要哪個顏色？");
    await rpc("SendMessage", msg("藍", { taskId: t.id }));
    const done = await poll(t.id, (x) => x.status.state === "TASK_STATE_COMPLETED");
    expect(done.artifacts[0].parts[0].text).toBe("好，藍色");
  });
});

// ------------------------------------------------------------------ agents that are not EdgeMind

/** A v0.3 JSON-RPC agent (bearer auth): returns `working` on message/send, `completed` on the next tasks/get. */
const v03 = { token: "v03-secret", tasks: new Map<string, any>(), calls: [] as any[], askNext: false };
local.routes.push(async (url, init) => {
  if (url.host !== "v03.test") return undefined;
  if (url.pathname === "/.well-known/agent-card.json") {
    return Response.json({
      protocolVersion: "0.3.0", name: "Py Agent", description: "某個 Python agent", url: "https://v03.test/a2a", preferredTransport: "JSONRPC", version: "2.5",
      capabilities: { streaming: true }, securitySchemes: { bearer: { type: "http", scheme: "bearer" } }, security: [{ bearer: [] }],
      defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: [{ id: "writer", name: "寫作", description: "", tags: [] }],
    });
  }
  if (url.pathname !== "/a2a") return new Response("nope", { status: 404 });
  if (new Headers(init.headers).get("authorization") !== `Bearer ${v03.token}`) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "bad token" } }, { status: 401 });
  const body = JSON.parse(String(init.body));
  v03.calls.push(body);
  const { id, method, params } = body;
  if (method === "message/send") {
    const m = params.message;
    if (m.taskId) {
      const t = v03.tasks.get(m.taskId);
      t.status = { state: "completed" };
      t.artifacts = [{ artifactId: "a", parts: [{ kind: "text", text: `收到補充：${m.parts[0].text}` }] }];
      return Response.json({ jsonrpc: "2.0", id, result: t });
    }
    const t = { kind: "task", id: `t${v03.tasks.size + 1}`, contextId: m.contextId ?? `ctx${v03.tasks.size + 1}`, status: { state: "working" }, ask: v03.askNext };
    v03.askNext = false;
    v03.tasks.set(t.id, t);
    return Response.json({ jsonrpc: "2.0", id, result: t });
  }
  if (method === "tasks/get") {
    const t = v03.tasks.get(params.id);
    if (!t) return Response.json({ jsonrpc: "2.0", id, error: { code: -32001, message: "Task not found" } });
    if (t.status.state === "working") {
      t.status = t.ask
        ? { state: "input-required", message: { kind: "message", role: "agent", messageId: "x", parts: [{ kind: "text", text: "要寫給誰？" }] } }
        : { state: "completed" };
      if (!t.ask) t.artifacts = [{ artifactId: "a", parts: [{ kind: "text", text: "Py 的答案" }] }];
    }
    return Response.json({ jsonrpc: "2.0", id, result: t });
  }
  return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
});

/** A v1.0 HTTP+JSON agent with an API key header, answering with a direct Message. */
const rest10 = { key: "k-123", bodies: [] as any[] };
local.routes.push(async (url, init) => {
  if (url.host !== "rest.test") return undefined;
  if (url.pathname === "/agents/echo/.well-known/agent-card.json" || url.pathname === "/.well-known/agent-card.json") {
    return Response.json({
      name: "Echo", description: "echo", version: "1", capabilities: {}, defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"], skills: [{ id: "echo", name: "Echo", description: "", tags: [] }],
      supportedInterfaces: [{ url: "grpc.rest.test:443", protocolBinding: "GRPC", protocolVersion: "1.0" }, { url: "https://rest.test/agents/echo/v1", protocolBinding: "HTTP+JSON", protocolVersion: "1.0" }],
      securitySchemes: { key: { apiKeySecurityScheme: { location: "header", name: "X-Api-Key" } } }, securityRequirements: [{ schemes: { key: { list: [] } } }],
    });
  }
  const h = new Headers(init.headers);
  if (h.get("x-api-key") !== rest10.key) return Response.json({ error: { code: 401, message: "no key" } }, { status: 401 });
  if (h.get("a2a-version") !== "1.0") return Response.json({ error: { code: 400, message: "version" } }, { status: 400 });
  if (url.pathname.startsWith("/agents/echo/v1/tasks/")) return Response.json({ error: { code: 404, status: "NOT_FOUND", message: "no", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TASK_NOT_FOUND", domain: "a2a-protocol.org" }] } }, { status: 404 });
  if (url.pathname === "/agents/echo/v1/message:send" && init.method === "POST") {
    const b = JSON.parse(String(init.body));
    rest10.bodies.push(b);
    return Response.json({ message: { messageId: "r1", role: "ROLE_AGENT", contextId: "c-echo", parts: [{ text: `echo: ${b.message.parts[0].text.includes("ping") ? "ping" : "?"}` }] } });
  }
  return new Response("not found", { status: 404 });
});

describe("console: remote agents through A2A", () => {
  let edgemindId = "";

  it("normalizes URLs and picks interfaces and auth from cards", () => {
    expect(normalizeAgentUrl("https://x.example.com/a/")).toBe("https://x.example.com/a");
    expect(() => normalizeAgentUrl("http://x.example.com")).toThrow("https");
    expect(() => chooseInterface({ supportedInterfaces: [{ url: "grpc.x:443", protocolBinding: "GRPC", protocolVersion: "1.0" }] })).toThrow("沒有我們支援的介面");
    expect(chooseAuth({ securitySchemes: { o: { oauth2SecurityScheme: { flows: {} } } } })).toMatchObject({ auth: { type: "bearer" }, note: expect.stringContaining("OAuth") });
    expect(chooseAuth({}).auth.type).toBe("none");
  });

  it("adds another EdgeMind by its base URL (card discovery) and checks the token", async () => {
    const c = local.client();
    const card = await c.post("/console/a2a/discover", { url: "https://remote.test" });
    expect(card.status, JSON.stringify(card.body)).toBe(200);
    expect(card.body).toMatchObject({ card: { name: "遠端 EdgeMind" }, interface: { binding: "JSONRPC", version: "1.0" }, auth: { type: "bearer" } });
    const bad = await c.post("/agents", { name: "遠端研究員", kind: "remote", remoteUrl: "https://remote.test", remoteToken: "em_nope" });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toContain("拒絕認證");
    const noTok = await c.post("/agents", { name: "遠端研究員", kind: "remote", remoteUrl: "https://remote.test" });
    expect(noTok.body.message).toContain("要求認證");
    const ok = await c.post("/agents", { name: "遠端研究員", kind: "remote", remoteUrl: "https://remote.test/", remoteToken: token, description: "在另一台" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body).toMatchObject({ kind: "remote", remoteUrl: "https://remote.test", remoteAuthType: "bearer", a2aInterface: { binding: "JSONRPC", version: "1.0" }, a2aCard: { name: "遠端 EdgeMind" } });
    expect(JSON.stringify(ok.body)).not.toContain(token);
    edgemindId = ok.body.id;
  });

  it("runs a task on the other EdgeMind and collects its artifact", async () => {
    const c = local.client();
    remote.script.push(textReply("遠端的研究結果"));
    const t = (await c.post("/agent-tasks", { agentId: edgemindId, title: "遠端研究", prompt: "查一下" })).body;
    const done = await until(async () => {
      const x = (await c.get("/agent-tasks")).body.tasks.find((y: any) => y.id === t.id);
      return x.status === "done" ? x : null;
    }, "remote task done");
    expect(done).toMatchObject({ result: "遠端的研究結果" });
    expect(done.remoteRunId).toBeTruthy();
    const prompt = remote.llmBodies[remote.llmBodies.length - 1].messages.filter((m: any) => m.role === "user").pop().content;
    expect(JSON.stringify(prompt)).toContain("遠端研究員");
  });

  it("shows the other EdgeMind's tool approvals in the inbox and decides them", async () => {
    const c = local.client();
    remote.script.push(callsReply([{ id: "m2", name: "memory_save", args: { content: "遠端記憶" } }]), textReply("記好了"));
    const t = (await c.post("/agent-tasks", { agentId: edgemindId, title: "遠端記憶", prompt: "記住" })).body;
    const item = await until(async () => (await c.get("/console/overview")).body.inbox.find((i: any) => i.remote && i.agentId === edgemindId), "remote approval");
    expect(item).toMatchObject({ toolName: "memory_save", kind: "approval", toolCallId: "m2", remote: true });
    const r = await c.post("/console/remote-approvals", { agentId: edgemindId, runId: item.runId, toolCallId: item.toolCallId, decision: "allow_once" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const done = await until(async () => {
      const x = (await c.get("/agent-tasks")).body.tasks.find((y: any) => y.id === t.id);
      return x.status === "done" ? x : null;
    }, "approved remote task");
    expect(done.result).toBe("記好了");
  });

  it("keeps one A2A context per group member", async () => {
    const c = local.client();
    const g = (await c.post("/groups", { title: "跨部署", memberIds: [edgemindId], mode: "mention" })).body;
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
    expect(remote.llmBodies[remote.llmBodies.length - 1].messages.filter((m: any) => m.role === "user")).toHaveLength(2);
  });

  it("uses a v0.3 JSON-RPC agent that is not EdgeMind, input-required questions included", async () => {
    const c = local.client();
    const ok = await c.post("/agents", { name: "Py", kind: "remote", remoteUrl: "https://v03.test", remoteToken: v03.token, a2aSkill: "writer" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.a2aInterface).toMatchObject({ binding: "JSONRPC", version: "0.3", url: "https://v03.test/a2a" });
    const t = (await c.post("/agent-tasks", { agentId: ok.body.id, title: "寫", prompt: "寫一段" })).body;
    const done = await until(async () => {
      const x = (await c.get("/agent-tasks")).body.tasks.find((y: any) => y.id === t.id);
      return x.status === "done" ? x : null;
    }, "v0.3 task");
    expect(done.result).toBe("Py 的答案");
    const send = v03.calls.find((x) => x.method === "message/send");
    expect(send.params.configuration.blocking).toBe(false);
    expect(send.params.message).toMatchObject({ kind: "message", role: "user", parts: [{ kind: "text" }], metadata: { skillId: "writer" } });
    // input-required with plain text: an inbox question, answered as a message on the task
    v03.askNext = true;
    const t2 = (await c.post("/agent-tasks", { agentId: ok.body.id, title: "信", prompt: "寫封信" })).body;
    const item = await until(async () => (await c.get("/console/overview")).body.inbox.find((i: any) => i.agentId === ok.body.id), "v0.3 question");
    expect(item).toMatchObject({ kind: "question", args: { question: "要寫給誰？" }, remote: true });
    expect((await c.post("/console/remote-approvals", { agentId: ok.body.id, runId: item.runId, answer: "給老闆" })).status).toBe(200);
    const done2 = await until(async () => {
      const x = (await c.get("/agent-tasks")).body.tasks.find((y: any) => y.id === t2.id);
      return x.status === "done" ? x : null;
    }, "answered v0.3 task");
    expect(done2.result).toBe("收到補充：給老闆");
    expect(v03.calls.filter((x) => x.method === "message/send").pop().params.message.taskId).toBe(item.runId);
  });

  it("uses a v1.0 HTTP+JSON agent with an API key, a card under a path, and direct Message replies", async () => {
    const c = local.client();
    const ok = await c.post("/agents", { name: "Echo", kind: "remote", remoteUrl: "https://rest.test/agents/echo/.well-known/agent-card.json", remoteToken: rest10.key });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body).toMatchObject({ remoteAuthType: "apiKey", a2aInterface: { binding: "HTTP+JSON", version: "1.0", url: "https://rest.test/agents/echo/v1" } });
    const t = (await c.post("/agent-tasks", { agentId: ok.body.id, title: "回聲", prompt: "ping" })).body;
    const done = await until(async () => {
      const x = (await c.get("/agent-tasks")).body.tasks.find((y: any) => y.id === t.id);
      return x.status === "done" ? x : null;
    }, "echo task");
    expect(done.result).toBe("echo: ping");
    expect(rest10.bodies[0].configuration).toMatchObject({ returnImmediately: true });
    expect(rest10.bodies[0].message.role).toBe("ROLE_USER");
    expect((await c.post("/agents", { name: "Echo2", kind: "remote", remoteUrl: "https://rest.test/agents/echo/.well-known/agent-card.json", remoteToken: "wrong" })).body.message).toContain("拒絕認證");
  });
});
