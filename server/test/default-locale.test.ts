/**
 * English is the default language: a request with no `X-EdgeMind-Locale` header on a deployment that never stored
 * `ui_locale` gets English. (The other suites fall back to zh-TW through test/setup-locale.ts.) Choosing zh-TW, by
 * header or deployment setting, still gives exactly the zh-TW text.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_LOCALE, SOURCE_LOCALE, deploymentLocale, lmsg, setDefaultLocaleForTests, t, tz } from "../src/i18n";
import { defaultSystemPrompt, DEFAULT_SYSTEM_PROMPT } from "../src/agent/context";
import { describeSpec } from "../src/scheduler/cron";
import { branchToMarkdown } from "../src/routes/workspace";
import { Harness } from "./harness";
import { S3Mock } from "./s3-mock";

const missingConv = "/conversations/00000000-0000-0000-0000-000000000000/messages";

beforeAll(() => setDefaultLocaleForTests("en"));
afterAll(() => setDefaultLocaleForTests("zh-TW"));

describe("default locale", () => {
  it("ships as en; zh-TW stays the source language", () => {
    expect(readFileSync(new URL("../src/i18n/index.ts", import.meta.url), "utf8")).toMatch(/export let DEFAULT_LOCALE: Locale = "en";/);
    expect(DEFAULT_LOCALE).toBe("en");
    expect(SOURCE_LOCALE).toBe("zh-TW");
    // internal texts (thrown errors' .message, logs) keep their zh-TW source text
    expect(String(lmsg("common.projectNotFound"))).toBe("找不到專案");
    expect(tz("common.projectNotFound")).toBe("找不到專案");
  });

  it("texts rendered without a locale are English", () => {
    expect(t(undefined, "chat.newChat")).toBe("New chat");
    expect(describeSpec({ type: "interval", everyMinutes: 90, timezone: "UTC" })).toBe("Every 90 min");
    expect(branchToMarkdown("T", [{ role: "user", parts: [{ type: "text", text: "hi" }] }])).not.toContain("使用者");
    expect(defaultSystemPrompt()).not.toMatch(/\p{Script=Han}/u);
    expect(defaultSystemPrompt("zh-TW")).toBe(DEFAULT_SYSTEM_PROMPT);
  });
});

const s3 = new S3Mock();
const h = new Harness({ deps: { s3Fetch: s3.fetch } });
beforeAll(() => h.setup());
afterAll(() => h.teardown());
beforeEach(() => {
  h.script = [];
});

describe("requests", () => {
  it("no header, no setting ⇒ English; zh-TW by header or by deployment setting", async () => {
    const c = h.client();
    expect((await c.get("/settings/locale")).body).toEqual({ locale: null });
    expect(await deploymentLocale(h.t.database)).toBe("en");
    expect((await c.get(missingConv)).body).toEqual({ error: "not_found", message: "Conversation not found" });
    expect((await c.post("/projects", { name: "" })).body).toEqual({ error: "bad_request", message: "Enter a project name" });
    expect((await c.req("GET", missingConv, undefined, { headers: { "x-edgemind-locale": "zh-TW" } })).body.message).toBe("找不到對話");
    expect((await c.req("PUT", "/settings/locale", { locale: "zh-TW" })).body).toEqual({ locale: "zh-TW" });
    try {
      expect((await c.get(missingConv)).body.message).toBe("找不到對話");
      expect((await c.req("GET", missingConv, undefined, { headers: { "x-edgemind-locale": "en" } })).body.message).toBe("Conversation not found");
    } finally {
      await c.req("PUT", "/settings/locale", { locale: "en" });
    }
  });
});
