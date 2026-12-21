import { describe, expect, it } from "vitest";
import { storedTitle } from "../src/i18n";

const zhSamples = ["新對話", "排程任務", "[遠端] 主控臺", "[排程] 每日報告", "[任務] 整理檔案", "[群組] 研究 · 小明"];

describe("storedTitle", () => {
  it("zh-TW: returns input unchanged", () => {
    for (const s of zhSamples) expect(storedTitle("zh-TW", s)).toBe(s);
  });

  it("en: translates known defaults and prefixes, keeping the user's text inside", () => {
    expect(storedTitle("en", "新對話")).toBe("New chat");
    expect(storedTitle("en", "排程任務")).toBe("Scheduled task");
    expect(storedTitle("en", "[遠端] 主控臺")).toBe("[Remote] Console");
    expect(storedTitle("en", "[排程] 每日報告")).toBe("[Schedule] 每日報告");
    expect(storedTitle("en", "[任務] 整理檔案")).toBe("[Task] 整理檔案");
    expect(storedTitle("en", "[群組] 研究 · 小明")).toBe("[Group] 研究 · 小明");
  });

  it("en: arbitrary user text is untouched", () => {
    for (const s of ["My notes", "新對話 2", "關於排程任務", "[排程]沒有空格", "", "主控臺"]) expect(storedTitle("en", s)).toBe(s);
  });
});
