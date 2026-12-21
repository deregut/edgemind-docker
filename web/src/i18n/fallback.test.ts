import { describe, expect, it, vi } from "vitest";

// A partial dictionary: keys it lacks must fall back to zh-TW.
vi.mock("./locales/en", () => ({ default: { "common.save": "Save" }, textTranslations: {} }));

describe("missing translations", () => {
  it("fall back to zh-TW per key", async () => {
    const { loadLocale, t } = await import("./index");
    await loadLocale("en");
    expect(t("common.save")).toBe("Save");
    expect(t("common.cancel")).toBe("取消");
  });
});
