import { describe, expect, it, vi } from "vitest";

// The English chunk failing to load (e.g. offline) must leave the UI in zh-TW instead of breaking it.
vi.mock("./locales/en", () => {
  throw new Error("chunk failed");
});

describe("dictionary load failure", () => {
  it("falls back to zh-TW", async () => {
    const { getLocale, loadLocale, t } = await import("./index");
    vi.spyOn(console, "error").mockImplementation(() => {});
    await loadLocale("en");
    expect(getLocale()).toBe("zh-TW");
    expect(t("common.cancel")).toBe("取消");
  });
});
