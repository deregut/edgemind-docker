import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_LOCALE, SOURCE_LOCALE, format, getLocale, hasSavedLocale, loadLocale, localeHeaders, savedLocale, setLocale, t, translateText, type MessageKey } from "./index";
import zhTW from "./locales/zh-TW";
import en, { textTranslations } from "./locales/en";

afterEach(async () => {
  vi.unstubAllGlobals();
  await loadLocale("zh-TW");
});

const placeholders = (s: string) =>
  [...new Set([...s.matchAll(/\{([\w$]+)(?=[},])/g)].map((m) => m[1]))].sort();

describe("i18n runtime", () => {
  it("defaults to English; zh-TW keeps the exact current wording", async () => {
    expect(DEFAULT_LOCALE).toBe("en");
    expect(SOURCE_LOCALE).toBe("zh-TW");
    expect(getLocale()).toBe("en"); // nothing saved in this environment
    expect(t("common.cancel")).toBe("Cancel");
    await loadLocale("zh-TW");
    expect(t("common.cancel")).toBe("取消");
    expect(t("files.restoredTheContentOfV", { version: 3 })).toBe("已還原為 v3 的內容");
  });

  it("switches to English and back", async () => {
    await loadLocale("en");
    expect(getLocale()).toBe("en");
    expect(t("common.cancel")).toBe("Cancel");
    await loadLocale("zh-TW");
    expect(t("common.cancel")).toBe("取消");
  });

  it("returns the key itself for an unknown key", async () => {
    expect(t("no.suchKey" as MessageKey)).toBe("no.suchKey");
    await loadLocale("en");
    expect(t("no.suchKey" as MessageKey)).toBe("no.suchKey");
  });

  it("interpolates and pluralizes", () => {
    expect(format("Hello {name}", { name: "Ada" }, "en")).toBe("Hello Ada");
    expect(format("{n, plural, one {# file} other {# files}}", { n: 1 }, "en")).toBe("1 file");
    expect(format("{n, plural, one {# file} other {# files}}", { n: 4 }, "en")).toBe("4 files");
    expect(format("{n, plural, =0 {none} other {# left}}", { n: 0 }, "en")).toBe("none");
    expect(format("keep {missing} as-is", { other: 1 }, "en")).toBe("keep {missing} as-is");
    expect(format("{{secret:NAME}}", undefined, "en")).toBe("{{secret:NAME}}");
    expect(format("{x}", { x: null }, "en")).toBe("");
  });

  it("only uses a saved, known locale; otherwise English", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
    expect(savedLocale()).toBe("en");
    store.set("em-locale", "fr");
    expect(savedLocale()).toBe("en");
    store.set("em-locale", "zh-TW");
    expect(savedLocale()).toBe("zh-TW");
  });

  it("setLocale persists the choice and reloads", () => {
    const store = new Map<string, string>();
    const reload = vi.fn();
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
    vi.stubGlobal("window", { location: { reload } });
    setLocale("zh-TW");
    expect(store.get("em-locale")).toBe("zh-TW");
    setLocale("en");
    expect(store.has("em-locale")).toBe(false);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("translates known server / shared zh-TW text outside zh-TW only", async () => {
    expect(translateText("密碼錯誤")).toBe("密碼錯誤");
    await loadLocale("en");
    expect(translateText("密碼錯誤")).toBe("Wrong password");
    expect(translateText("登入失敗次數過多，請 15 分鐘後再試")).toBe("Too many failed sign-in attempts; try again in 15 minutes");
    expect(translateText("找不到檔案：docs/a.md")).toBe("File not found: docs/a.md");
    expect(translateText("something the table doesn't know")).toBe("something the table doesn't know");
    expect(translateText(undefined)).toBeUndefined();
  });
});

describe("locale files", () => {
  it("en has every zh-TW key, non-empty, with the same placeholders", () => {
    const zh = zhTW as Record<string, string>;
    const enD = en as Record<string, string>;
    expect(Object.keys(enD).sort()).toEqual(Object.keys(zh).sort());
    for (const k of Object.keys(zh)) {
      expect(enD[k].trim(), k).not.toBe("");
      expect(placeholders(enD[k]), k).toEqual(placeholders(zh[k]));
    }
  });

  it("server-text patterns keep their placeholders", () => {
    for (const [zh, out] of Object.entries(textTranslations)) expect(placeholders(out), zh).toEqual(placeholders(zh));
  });
});

describe("server locale header", () => {
  const storage = (v: string | null) => ({ getItem: () => v, setItem: () => {}, removeItem: () => {} });
  it("sends X-EdgeMind-Locale only after the user picked a language in this browser", () => {
    vi.stubGlobal("localStorage", storage(null));
    expect(hasSavedLocale()).toBe(false);
    expect(localeHeaders()).toEqual({});
    vi.stubGlobal("localStorage", storage("en"));
    expect(hasSavedLocale()).toBe(true);
    expect(localeHeaders()).toEqual({ "X-EdgeMind-Locale": "en" });
    vi.stubGlobal("localStorage", storage("xx"));
    expect(localeHeaders()).toEqual({});
  });
});
