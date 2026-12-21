/**
 * Server message catalog (src/i18n): zh-TW stays exactly what the server always produced when no language was ever
 * chosen; English when the request header or the deployment setting asks for it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import zhTW from "../src/i18n/zh-TW";
import en from "../src/i18n/en";
import { DEFAULT_LOCALE, LocalizedError, MsgList, errorText, lmsg, messageOf, normalizeLocale, t, tz, type MsgId } from "../src/i18n";
import { BadInput } from "../src/lib/errors";
import { describeSpec } from "../src/scheduler/cron";
import { branchToMarkdown } from "../src/routes/workspace";
import { cronInternalToken } from "../src/routes/schedules";
import { HINT_KEY } from "../src/scheduler/hint";
import { BACKUP_REPLACE_CONFIRM, BACKUP_REPLACE_CONFIRM_BY_LOCALE } from "../../shared/src/index";
import { Harness, textReply } from "./harness";
import { S3Mock } from "./s3-mock";

const placeholders = (s: string) => [...new Set([...s.matchAll(/\{([\w$]+)\}/g)].map((m) => m[1]))].sort();

describe("catalog", () => {
  it("en has every zh-TW id with the same placeholders", () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zhTW).sort());
    for (const id of Object.keys(zhTW) as (keyof typeof zhTW)[]) expect([id, placeholders(en[id])]).toEqual([id, placeholders(zhTW[id])]);
  });

  // Snapshot of the zh-TW text of user-visible strings that used to be hard-coded: with no locale set they must render
  // exactly as before (same characters, same full-width punctuation).
  it("zh-TW default renders the previous hard-coded text", () => {
    const zh = (id: MsgId, p?: Record<string, unknown>) => t(DEFAULT_LOCALE, id, p);
    expect(zh("chat.newChat")).toBe("新對話");
    expect(zh("chat.scheduledTask")).toBe("排程任務");
    expect(zh("schedules.schedule", { name: "早報" })).toBe("[排程] 早報");
    expect(zh("console.task", { title: "整理" })).toBe("[任務] 整理");
    expect(zh("console.group", { title: "研究群", name: "Writer" })).toBe("[群組] 研究群 · Writer");
    expect(zh("agentApi.console")).toBe("主控臺");
    expect(zh("agentApi.remoteConsole")).toBe("[遠端] 主控臺");
    expect(zh("a2a.a2aClient")).toBe("A2A 用戶端");
    expect(zh("a2a.edgemindPersonalAiAgent")).toBe("EdgeMind 個人 AI agent");
    expect(zh("a2a.normal")).toBe("一般");
    expect(zh("common.conversationNotFound")).toBe("找不到對話");
    expect(zh("auth.thePasswordNeedsAtLeast", { n: 8 })).toBe("密碼至少需要 8 個字元");
    expect(zh("backup.replaceModeNeedsTypedTo", { text: BACKUP_REPLACE_CONFIRM })).toBe("取代模式需要輸入「清除並還原」確認");
    expect(zh("common.couldntConnect", { e: new Error("ECONNREFUSED") })).toBe("無法連線：ECONNREFUSED");
    expect(describeSpec({ type: "weekly", time: "09:00", weekdays: [1, 3], timezone: "Asia/Taipei" })).toBe("每週一、三 09:00（Asia/Taipei）");
    expect(describeSpec({ type: "cron", cron: "0 * * * *", timezone: "UTC" })).toBe("cron「0 * * * *」（UTC）");
    expect(describeSpec({ type: "interval", everyMinutes: 120, timezone: "UTC" })).toBe("每 2 小時");
    expect(branchToMarkdown("T", [{ role: "user", parts: [{ type: "text", text: "hi" }] }])).toBe("# T\n\n## 使用者\n\nhi\n");
  });

  it("errors keep their zh-TW message and remember the catalog message", () => {
    const e = new BadInput(lmsg("common.projectNotFound"));
    expect(e.message).toBe("找不到專案");
    expect(String(lmsg("common.projectNotFound"))).toBe("找不到專案");
    expect(JSON.stringify({ m: lmsg("common.projectNotFound") })).toBe('{"m":"找不到專案"}');
    expect(errorText("en", e)).toBe("Project not found");
    expect(errorText("en", new Error("plain"))).toBe("plain");
    expect(new BadInput("raw text").message).toBe("raw text");
    // nested: a Msg / localized error as a parameter renders in the same language
    const inner = new LocalizedError(lmsg("a2a.connectionTimedOut"));
    expect(t("en", "common.couldntConnect", { e: inner })).toBe(`${en["common.couldntConnect"].replace("{e}", "Connection timed out")}`);
    expect(t("zh-TW", "common.couldntConnect", { e: inner })).toBe("無法連線：連線逾時");
    expect(t("en", "a2a.agentCardNotFound", { tried: new MsgList(["x", lmsg("a2a.notAnAgentCard", { cardUrl: "u" })], "；") })).toBe("Agent Card not found (x；u: not an Agent Card)");
    expect(messageOf(e)).toBe(e.i18n);
    expect(tz("common.projectNotFound")).toBe("找不到專案");
  });

  it("normalizes locale ids", () => {
    expect(normalizeLocale("en-US")).toBe("en");
    expect(normalizeLocale("zh-Hant-TW")).toBe("zh-TW");
    expect(normalizeLocale("fr")).toBeNull();
    expect(normalizeLocale(undefined)).toBeNull();
  });
});

const s3 = new S3Mock();
const h = new Harness({ deps: { s3Fetch: s3.fetch } });
beforeAll(() => h.setup());
afterAll(() => h.teardown());
beforeEach(() => {
  h.script = [];
});

const missingConv = "/conversations/00000000-0000-0000-0000-000000000000/messages";
const EN = { "x-edgemind-locale": "en" };

describe("request locale", () => {
  it("no header, no setting ⇒ zh-TW exactly as before; header ⇒ English; codes and shape unchanged", async () => {
    const c = h.client();
    expect((await c.get("/settings/locale")).body).toEqual({ locale: null });
    const zh = await c.get(missingConv);
    expect(zh).toMatchObject({ status: 404, body: { error: "not_found", message: "找不到對話" } });
    const enRes = await c.req("GET", missingConv, undefined, { headers: EN });
    expect(enRes).toMatchObject({ status: 404, body: { error: "not_found", message: "Conversation not found" } });
    expect(Object.keys(enRes.body).sort()).toEqual(Object.keys(zh.body).sort());
    // BadInput through the app error handler
    const bad = await c.post("/projects", { name: "" });
    expect(bad.body).toEqual({ error: "bad_request", message: "請輸入專案名稱" });
    expect((await c.post("/projects", { name: "" }, { headers: EN })).body).toEqual({ error: "bad_request", message: "Enter a project name" });
    // Accept-Language is ignored on purpose
    expect((await c.req("GET", missingConv, undefined, { headers: { "accept-language": "en-US,en;q=0.9" } })).body.message).toBe("找不到對話");
  });

  it("GET /tools descriptions are English whatever the request locale (tool definitions are always English)", async () => {
    const c = h.client();
    const zh = (await c.get("/tools")).body as { name: string; description: string }[];
    const en = (await c.req("GET", "/tools", undefined, { headers: EN })).body as { name: string; description: string }[];
    expect(en.map((t) => t.name)).toEqual(zh.map((t) => t.name));
    expect(zh).toEqual(en);
    expect(zh.filter((t) => /\p{Script=Han}/u.test(t.description)).map((t) => t.name)).toEqual([]);
    expect(zh.find((t) => t.name === "skill_load")?.description).toMatch(/^Load a Skill.s full instructions/);
  });

  it("deployment setting applies to header-less requests (API clients, cron); the header still wins", async () => {
    const c = h.client();
    expect((await c.req("PUT", "/settings/locale", { locale: "klingon" })).status).toBe(400);
    expect((await c.req("PUT", "/settings/locale", { locale: "en" })).body).toEqual({ locale: "en" });
    try {
      expect((await c.get("/settings/locale")).body).toEqual({ locale: "en" });
      expect((await c.get(missingConv)).body.message).toBe("Conversation not found");
      expect((await c.req("GET", missingConv, undefined, { headers: { "x-edgemind-locale": "zh-TW" } })).body.message).toBe("找不到對話");
      expect((await c.post("/schedules/preview", { schedule: { type: "interval", everyMinutes: 90, timezone: "UTC" } })).body.summary).toBe("Every 90 min");
      // shared validators (secret name / allowed domains) are rebuilt from the catalog
      expect((await c.post("/secrets", { name: "A-B c", value: "vvvv" })).body.message).toBe("Names may only use letters, digits and underscores, must not start with a digit (max 64 characters), e.g. E2B_API_KEY (can't contain “-”, spaces)");
      expect((await c.post("/secrets", { name: "OK_KEY", value: "vvvv", allowedDomains: ["bad domain", "*.com"] })).body.message).toBe("Invalid domain: bad domain (enter a host name such as api.e2b.app or *.example.com); Wildcard domain too broad: *.com (must be at least like *.example.com)");
      expect((await c.post("/secrets", { name: "A-B c", value: "vvvv" }, { headers: { "x-edgemind-locale": "zh-TW" } })).body.message).toBe("名稱只能使用英文字母、數字與底線，且不可以數字開頭（最多 64 字元），例如 E2B_API_KEY（不能包含 「-」、空白）");

      // a scheduled run started by a header-less cron tick gets an English title
      const task = (await c.post("/schedules", { name: "Digest", prompt: "hi", modelId: h.modelRowId, schedule: { type: "cron", cron: "0 * * * *", timezone: "UTC" } })).body;
      await h.t.database.query("UPDATE scheduled_tasks SET next_run_at = now() - interval '1 minute' WHERE id = $1", [task.id]);
      s3.objects.delete(`edgemind/${HINT_KEY}`);
      s3.objects.delete(HINT_KEY);
      h.script = [textReply("ok")];
      const tick = await c.req("POST", "/cron/tick", undefined, { csrf: false, headers: { cookie: "", "x-edgemind-cron": await cronInternalToken(h.env.JWT_SECRET) } });
      const started = tick.body.started[0];
      const msgs = (await c.get(`/conversations/${started.conversationId}/messages`)).body;
      expect(msgs.conversation.title).toBe("[Schedule] Digest");
      await c.req("DELETE", `/schedules/${task.id}`);
    } finally {
      await c.req("PUT", "/settings/locale", { locale: "zh-TW" });
    }
    expect((await c.get(missingConv)).body.message).toBe("找不到對話");
  });

  it("backup replace confirmation: zh-TW phrase always, plus the request language's phrase", async () => {
    const c = h.client();
    const manifest = { ...(await c.post("/backup/export/start", { includeSecrets: false, includeFiles: false })).body.manifest, tables: [] };
    const begin = (confirm: string, headers?: Record<string, string>) => c.post("/backup/import/begin", { manifest, mode: "replace", confirm, importSecrets: false }, { headers });
    const wrongZh = await begin("nope");
    expect(wrongZh.body).toEqual({ error: "bad_request", message: "取代模式需要輸入「清除並還原」確認" });
    const wrongEn = await begin("nope", EN);
    expect(wrongEn.body.message).toContain(BACKUP_REPLACE_CONFIRM_BY_LOCALE.en);
    expect((await begin(BACKUP_REPLACE_CONFIRM_BY_LOCALE.en)).status).toBe(400); // English phrase needs an English request
    expect((await begin(BACKUP_REPLACE_CONFIRM_BY_LOCALE.en, EN)).status).toBe(200);
    expect((await begin(BACKUP_REPLACE_CONFIRM, EN)).status).toBe(200);
    expect((await begin(BACKUP_REPLACE_CONFIRM)).status).toBe(200);
  });
});
