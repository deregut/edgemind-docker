/**
 * Interface language: English by default, switch to 正體中文 in Settings → Appearance → Language (persisted per browser
 * and for the deployment, page reloads), API messages come from the server in that language, another browser with no
 * choice of its own adopts it, and switching back restores English.
 */
import { expect, test } from "@playwright/test";
import { api, ensureSetup } from "./support/setup";

test.afterEach(async ({ page }) => {
  await page.evaluate(() => localStorage.removeItem("em-locale"));
  await api(page, "/settings/locale", "PUT", { locale: "zh-TW" }).catch(() => {}); // the other specs pin zh-TW
});

const missing = "/conversations/00000000-0000-0000-0000-000000000000/messages";

test("English by default, switch to 正體中文 and back", async ({ page }) => {
  await ensureSetup(page, { locale: null });
  // The other specs pinned zh-TW for the deployment; put it back to English. (A deployment that never picked a
  // language, ui_locale absent, is English too: server/test/default-locale.test.ts. Deleting the row here would be
  // hidden by the server's 30 s per-isolate cache of the setting.)
  await api(page, "/settings/locale", "PUT", { locale: "en" });
  await page.evaluate(() => localStorage.removeItem("em-locale"));
  await page.goto("/settings?tab=appearance");
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  expect(await page.evaluate(() => localStorage.getItem("em-locale"))).toBeNull();
  expect(await api(page, "/settings/locale")).toEqual({ locale: "en" });
  await expect(api(page, missing)).rejects.toThrow("Conversation not found");

  // English default: server text arrives in English, no translation needed.
  await page.goto("/usage");
  const tz = page.getByText("Time zone (for “today”)").locator("..").getByRole("textbox");
  await tz.fill("Not/AZone");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Invalid time zone (use an IANA name such as Asia/Taipei)")).toBeVisible();

  await page.goto("/settings?tab=appearance");
  await page.getByLabel("Language").selectOption("zh-TW");
  await expect(page.getByRole("heading", { name: "設定" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-Hant-TW");
  expect(await page.evaluate(() => localStorage.getItem("em-locale"))).toBe("zh-TW");
  await expect(page.getByRole("tab", { name: "外觀" })).toBeVisible();

  // Stored for the deployment too: header-less API clients now get zh-TW from the server itself.
  expect(await api(page, "/settings/locale")).toEqual({ locale: "zh-TW" });
  await expect(api(page, missing)).rejects.toThrow("找不到對話");

  // A second browser that never picked a language adopts the deployment's choice.
  const other = await page.context().browser()!.newContext();
  const p2 = await other.newPage();
  await ensureSetup(p2, { locale: null });
  await p2.goto("/settings?tab=appearance");
  await expect(p2.getByRole("heading", { name: "設定" })).toBeVisible();
  expect(await p2.evaluate(() => localStorage.getItem("em-locale"))).toBe("zh-TW");
  await other.close();

  // Still zh-TW after a reload and on other pages; sidebar navigation too.
  await page.goto("/schedules");
  await expect(page.getByRole("button", { name: "新增排程" })).toBeVisible();
  await expect(page.getByRole("link", { name: "設定" })).toBeVisible();

  await page.goto("/settings?tab=appearance");
  await page.getByLabel("Language").selectOption("en");
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  expect(await page.evaluate(() => localStorage.getItem("em-locale"))).toBeNull();
  expect(await api(page, "/settings/locale")).toEqual({ locale: "en" });
  await expect(api(page, missing)).rejects.toThrow("Conversation not found");
});
