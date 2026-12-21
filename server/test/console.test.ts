import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Harness, callsReply, textReply } from "./harness";
import { S3Mock } from "./s3-mock";
import { mentionedMembers, isPass } from "../src/console/orchestrator";

const s3 = new S3Mock();
const h = new Harness({ deps: { s3Fetch: s3.fetch } });
beforeAll(() => h.setup());
afterAll(() => h.teardown());
beforeEach(() => { h.script = []; h.llmBodies = []; });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lastUserText = (body: any) => {
  const users = body.messages.filter((m: any) => m.role === "user");
  const m = users[users.length - 1];
  return typeof m.content === "string" ? m.content : m.content.map((p: any) => p.text ?? "").join("");
};

async function until<T>(fn: () => Promise<T | undefined | null | false>, what: string, tries = 150): Promise<T> {
  const c = h.client();
  for (let i = 0; i < tries; i++) {
    await c.post("/console/advance");
    const v = await fn();
    if (v) return v as T;
    await sleep(40);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function agent(name: string, extra: Record<string, unknown> = {}) {
  const r = await h.client().post("/agents", { name, description: `${name} 的角色`, modelId: h.modelRowId, permissionMode: "full", ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; name: string };
}

describe("console helpers", () => {
  it("parses @mentions (longest name wins, order of appearance) and PASS", () => {
    const m = (id: string, name: string) => ({ id, name } as any);
    const members = [m("1", "Dev"), m("2", "Dev Lead"), m("3", "研究員")];
    expect(mentionedMembers("請 @研究員 查，然後 @Dev Lead 審，@Dev 寫", members).map((x) => x.id)).toEqual(["3", "2", "1"]);
    expect(mentionedMembers("沒有點名", members)).toEqual([]);
    expect(isPass("PASS")).toBe(true);
    expect(isPass(" pass。")).toBe(true);
    expect(isPass("PASS 但我想補充")).toBe(false);
  });
});

describe("agents", () => {
  it("validates and manages agents; agent tools appear only once one exists", async () => {
    const c = h.client();
    expect((await c.post("/agents", { name: "" })).status).toBe(400);
    expect((await c.post("/agents", { name: "a@b" })).status).toBe(400);
    // no agents yet → the model is not offered the agent_* tools
    h.script.push(textReply("嗨"));
    await h.chat({ content: "hi" });
    expect(h.llmBodies[0].tools.map((t: any) => t.function.name)).not.toContain("agent_delegate");

    const a = await agent("寫手");
    expect((await c.post("/agents", { name: "寫手" })).status).toBe(400); // duplicate
    const p = await c.req("PATCH", `/agents/${a.id}`, { avatar: "✍️", tags: ["文案", "文案"], maxConcurrent: 2 });
    expect(p.body).toMatchObject({ avatar: "✍️", tags: ["文案"], maxConcurrent: 2, kind: "local" });
    expect((await c.req("PATCH", `/agents/${a.id}`, { kind: "remote" })).status).toBe(400);

    h.script.push(textReply("嗨"));
    await h.chat({ content: "hi again" });
    expect(h.llmBodies[1].tools.map((t: any) => t.function.name)).toEqual(expect.arrayContaining(["agent_list", "agent_delegate", "agent_tasks"]));
    expect((await c.get("/agents")).body.agents.map((x: any) => x.name)).toContain("寫手");
  });
});

describe("task dispatch", () => {
  it("runs a task as the agent, then a dependent task with the first result handed over", async () => {
    const c = h.client();
    const r = await agent("研究員", { instructions: "回答要附來源" });
    const w = (await c.get("/agents")).body.agents.find((x: any) => x.name === "寫手");
    h.script.push(textReply("研究結果：A 比 B 快 30%"), textReply("文章：A 勝出"));
    const t1 = (await c.post("/agent-tasks", { agentId: r.id, title: "比較 A 與 B", prompt: "比較 A 和 B 的速度" })).body;
    const t2 = await c.post("/agent-tasks", { agentId: w.id, title: "寫成短文", prompt: "根據研究寫短文", dependsOn: [t1.id] });
    expect(t2.status).toBe(201);
    const done = await until(async () => {
      const ts = (await c.get("/agent-tasks")).body.tasks;
      const b = ts.find((x: any) => x.id === t2.body.id);
      return b.status === "done" ? ts : null;
    }, "both tasks done");
    const a1 = done.find((x: any) => x.id === t1.id);
    expect(a1).toMatchObject({ status: "done", result: "研究結果：A 比 B 快 30%" });
    expect(done.find((x: any) => x.id === t2.body.id).result).toBe("文章：A 勝出");
    // the first prompt carries the agent's role; the second carries the first result
    expect(lastUserText(h.llmBodies[0])).toContain("你是「研究員」");
    expect(lastUserText(h.llmBodies[0])).toContain("回答要附來源");
    expect(lastUserText(h.llmBodies[1])).toContain("研究結果：A 比 B 快 30%");
    // task conversations are ordinary (listed) conversations titled [任務]
    const convs = (await c.get("/conversations")).body;
    expect(convs.some((x: any) => x.id === a1.conversationId && x.title.startsWith("[任務]"))).toBe(true);
  });

  it("fails dependents of a failed task, cancels and retries", async () => {
    const c = h.client();
    const w = (await c.get("/agents")).body.agents.find((x: any) => x.name === "寫手");
    await c.req("PATCH", `/agents/${w.id}`, { enabled: false }); // nothing starts while disabled
    const t1 = (await c.post("/agent-tasks", { agentId: w.id, title: "先做", prompt: "x" })).body;
    const t2 = (await c.post("/agent-tasks", { agentId: w.id, title: "後做", prompt: "y", dependsOn: [t1.id] })).body;
    await c.post("/console/advance");
    expect((await c.post(`/agent-tasks/${t1.id}/cancel`)).body.status).toBe("cancelled");
    await c.post("/console/advance");
    const ts = (await c.get("/agent-tasks")).body.tasks;
    expect(ts.find((x: any) => x.id === t2.id)).toMatchObject({ status: "failed" });
    expect(ts.find((x: any) => x.id === t2.id).error).toContain("前置任務未完成");
    expect((await c.post(`/agent-tasks/${t1.id}/retry`)).status).toBe(201);
    expect((await c.req("DELETE", `/agent-tasks/${t2.id}`)).status).toBe(200);
    await c.req("PATCH", `/agents/${w.id}`, { enabled: true });
    h.script.push(textReply("重試完成"));
    await until(async () => (await c.get("/agent-tasks?status=queued")).body.tasks.length === 0 && (await c.get("/agent-tasks?status=running")).body.tasks.length === 0, "retry done");
  });

  it("agent_delegate queues tasks for other agents and reports the batch back to the coordinator", async () => {
    const c = h.client();
    h.script.push(
      callsReply([{ id: "d1", name: "agent_delegate", args: { tasks: [{ agent: "研究員", title: "查價格", task: "查 X 的價格" }, { agent: "@寫手", title: "寫摘要", task: "寫摘要", after: [1] }] } }]),
      textReply("已派發，稍後回報"),
      textReply("價格是 $10"),
      textReply("摘要：X 要價 $10"),
      textReply("整理：X 售價 $10，摘要已完成"),
    );
    const res = await h.chat({ content: "幫我調查 X", permissionMode: "full" });
    const conv = (res.events.find((e: any) => e.type === "run") as any).conversationId;
    const result = (res.events.find((e: any) => e.type === "tool-result") as any).result;
    expect(result.queued.map((q: any) => q.agent)).toEqual(["研究員", "寫手"]);
    const report = await until(async () => {
      const m = (await c.get(`/conversations/${conv}/messages`)).body;
      const all = m.messages ?? m;
      const users = all.filter((x: any) => x.role === "user");
      const last = users[users.length - 1];
      const assistantAfter = all.filter((x: any) => x.role === "assistant").some((x: any) => x.parts.some((p: any) => p.text?.includes("整理：")));
      return assistantAfter ? last : null;
    }, "coordinator report turn");
    const text = report.parts.map((p: any) => p.text).join("");
    expect(text).toContain("【主控臺回報】");
    expect(text).toContain("價格是 $10");
    expect(text).toContain("摘要：X 要價 $10");
    const tasks = (await c.get("/agent-tasks")).body.tasks.filter((t: any) => t.createdByConversationId === conv);
    expect(tasks.every((t: any) => t.status === "done" && t.origin === "agent")).toBe(true);
  });
});

describe("group chat", () => {
  it("mention mode: the named agent answers, its @mention brings in another; PASS posts nothing", async () => {
    const c = h.client();
    const all = (await c.get("/agents")).body.agents;
    const r = all.find((x: any) => x.name === "研究員");
    const w = all.find((x: any) => x.name === "寫手");
    const g = (await c.post("/groups", { title: "產品會議", memberIds: [r.id, w.id], mode: "mention", maxTurns: 4 })).body;
    h.script.push(textReply("我查到了，@寫手 請寫成文案"), textReply("文案：快又好"));
    const post = await c.post(`/groups/${g.id}/messages`, { text: "@研究員 查一下競品" });
    expect(post.status).toBe(201);
    const st = await until(async () => {
      const s = (await c.get(`/groups/${g.id}`)).body;
      return s.turn?.status === "done" ? s : null;
    }, "group round done");
    expect(st.messages.map((m: any) => [m.senderType, m.text])).toEqual([
      ["user", "@研究員 查一下競品"],
      ["agent", "我查到了，@寫手 請寫成文案"],
      ["agent", "文案：快又好"],
    ]);
    // 寫手's prompt showed what it had not seen (the owner's message and 研究員's answer)
    const wPrompt = lastUserText(h.llmBodies[1]);
    expect(wPrompt).toContain("[使用者] @研究員 查一下競品");
    expect(wPrompt).toContain("[研究員] 我查到了");
    // 寫手 mentioned nobody; 研究員 was not re-queued → only two LLM calls
    expect(h.llmBodies).toHaveLength(2);
    // agents' private group threads are not listed as conversations
    const convs = (await c.get("/conversations")).body;
    expect(convs.some((x: any) => x.title?.startsWith("[群組]"))).toBe(false);
    // a second owner message continues the same private thread (only the new messages are sent)
    h.script.push(textReply("PASS"), textReply("補充：價格也低"));
    await c.post(`/groups/${g.id}/messages`, { text: "大家還有補充嗎？" }); // no mention → everyone in order
    const st2 = await until(async () => {
      const s = (await c.get(`/groups/${g.id}`)).body;
      return s.turn?.status === "done" && s.messages.length === 5 ? s : null;
    }, "second round");
    expect(st2.messages[4]).toMatchObject({ senderType: "agent", agentId: w.id, text: "補充：價格也低" });
    const rSecond = lastUserText(h.llmBodies[2]);
    expect(rSecond).toContain("大家還有補充嗎？");
    expect(rSecond).toContain("[寫手] 文案：快又好");
    expect(rSecond).not.toContain("查一下競品"); // already seen
    expect(h.llmBodies[2].messages.filter((m: any) => m.role === "user").length).toBe(2); // same thread
  });

  it("caps agent turns per owner message and can be stopped", async () => {
    const c = h.client();
    const all = (await c.get("/agents")).body.agents;
    const r = all.find((x: any) => x.name === "研究員");
    const w = all.find((x: any) => x.name === "寫手");
    const g = (await c.post("/groups", { title: "乒乓", memberIds: [r.id, w.id], mode: "round_robin", maxTurns: 3 })).body;
    h.script.push(textReply("1 @寫手"), textReply("2 @研究員"), textReply("3 @寫手"), textReply("4 不該出現"));
    await c.post(`/groups/${g.id}/messages`, { text: "開始" });
    const st = await until(async () => {
      const s = (await c.get(`/groups/${g.id}`)).body;
      return s.turn?.status === "done" ? s : null;
    }, "capped round");
    expect(st.messages.filter((m: any) => m.senderType === "agent").map((m: any) => m.text)).toEqual(["1 @寫手", "2 @研究員", "3 @寫手"]);
    expect((await c.post(`/groups/${g.id}/stop`)).status).toBe(200);
  });
});

describe("group chat: moderator", () => {
  it("lets the helper model pick speakers until it says END", async () => {
    const c = h.client();
    expect((await c.req("PUT", "/settings/memory", { autoExtract: false, helperModelId: h.modelRowId })).status).toBe(200);
    const all = (await c.get("/agents")).body.agents;
    const r = all.find((x: any) => x.name === "研究員");
    const w = all.find((x: any) => x.name === "寫手");
    const g = (await c.post("/groups", { title: "主持", memberIds: [r.id, w.id], mode: "moderator", maxTurns: 5 })).body;
    h.script.push(textReply("寫手"), textReply("我來寫"), textReply("END"));
    await c.post(`/groups/${g.id}/messages`, { text: "誰能寫一句標語？" });
    const st = await until(async () => {
      const s = (await c.get(`/groups/${g.id}`)).body;
      return s.turn?.status === "done" ? s : null;
    }, "moderated round");
    expect(st.messages.filter((m: any) => m.senderType === "agent").map((m: any) => [m.agentId, m.text])).toEqual([[w.id, "我來寫"]]);
    expect(h.llmBodies[0].messages[0].content).toContain("主持人");
  });
});

describe("overview", () => {
  it("summarizes agents, inbox and activity", async () => {
    const c = h.client();
    const o = (await c.get("/console/overview")).body;
    expect(o.agents.map((a: any) => a.name).sort()).toEqual(["寫手", "研究員"]);
    expect(o.agents.every((a: any) => ["idle", "busy", "waiting_approval"].includes(a.state))).toBe(true);
    expect(o.counts.doneToday).toBeGreaterThanOrEqual(4);
    expect(o.activity.length).toBeGreaterThan(0);
    expect(Array.isArray(o.inbox)).toBe(true);
  });

  it("puts a waiting approval of a task in the inbox, labelled with its agent", async () => {
    const c = h.client();
    const a = await agent("小心翼翼", { permissionMode: "normal" });
    h.script.push(callsReply([{ id: "w1", name: "memory_save", args: { content: "記住這件事" } }]), textReply("好了"));
    await c.post("/agent-tasks", { agentId: a.id, title: "記憶", prompt: "記住" });
    const item = await until(async () => (await c.get("/console/overview")).body.inbox.find((i: any) => i.agentId === a.id), "approval in inbox");
    expect(item).toMatchObject({ toolName: "memory_save", source: "task", kind: "approval" });
    const card = (await c.get("/console/overview")).body.agents.find((x: any) => x.id === a.id);
    expect(card.state).toBe("waiting_approval");
    expect((await c.post(`/runs/${item.runId}/approvals`, { toolCallId: item.toolCallId, decision: "allow_once" })).status).toBe(200);
    await until(async () => (await c.get("/agent-tasks")).body.tasks.find((t: any) => t.agentId === a.id)?.status === "done", "approved task done");
    expect((await c.req("DELETE", `/agents/${a.id}`)).status).toBe(200);
  });
});
