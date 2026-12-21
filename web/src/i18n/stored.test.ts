import { beforeEach, describe, expect, it } from "vitest";
import { loadLocale } from "./index";
import { storedContent, storedText } from "./stored";

beforeEach(async () => {
  await loadLocale("zh-TW");
});

const zhSamples = ["新對話", "排程任務", "[排程] 每日報告", "[任務] 整理檔案", "[群組] 研究 · 小明", "[遠端] 主控臺"];

describe("storedText / storedContent", () => {
  it("zh-TW: returns input unchanged", () => {
    for (const s of zhSamples) expect(storedText(s)).toBe(s);
    expect(storedText("A2A 用戶端", "tokenName")).toBe("A2A 用戶端");
    expect(storedText("主控臺", "tokenName")).toBe("主控臺");
    expect(storedText(null)).toBeNull();
    expect(storedText(undefined)).toBeUndefined();
    expect(storedContent("前 [圖片：貓] 後")).toBe("前 [圖片：貓] 後");
  });

  it("en: translates known defaults and prefixes, keeping the user's text inside", async () => {
    await loadLocale("en");
    expect(storedText("新對話")).toBe("New chat");
    expect(storedText("排程任務")).toBe("Scheduled task");
    expect(storedText("[遠端] 主控臺")).toBe("[Remote] Console");
    expect(storedText("[排程] 每日報告")).toBe("[Schedule] 每日報告");
    expect(storedText("[任務] 整理檔案")).toBe("[Task] 整理檔案");
    expect(storedText("[群組] 研究 · 小明")).toBe("[Group] 研究 · 小明");
    expect(storedText("A2A 用戶端", "tokenName")).toBe("A2A client");
    expect(storedText("主控臺", "tokenName")).toBe("Console");
    expect(storedContent("前 [圖片：貓] 中 [圖片：狗] 後")).toBe("前 [Image: 貓] 中 [Image: 狗] 後");
  });

  it("en: arbitrary user text is untouched", async () => {
    await loadLocale("en");
    for (const s of ["My notes", "新對話 2", "關於排程任務", "[排程]沒有空格", "Console"]) expect(storedText(s)).toBe(s);
    // token-name defaults only apply to token names, not titles
    expect(storedText("A2A 用戶端")).toBe("A2A 用戶端");
    expect(storedText("主控臺")).toBe("主控臺");
    expect(storedContent("一般內容 [圖片] 無冒號")).toBe("一般內容 [圖片] 無冒號");
  });
});
