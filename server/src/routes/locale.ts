/**
 * Deployment UI language (owner, cookie-authenticated):
 *   GET /api/settings/locale   → { locale: "zh-TW" | "en" | null }   (null = never chosen ⇒ en)
 *   PUT /api/settings/locale   { locale }  → { locale }
 *
 * Stored in the existing key/value `settings` table under `ui_locale` (a new row, no migration). Used for server text
 * when a request carries no `X-EdgeMind-Locale` header (A2A / Agent API callers, cron, background work) and adopted by
 * browsers that have no language of their own yet. See docs/i18n.md.
 */
import type { Hono } from "hono";
import type { HonoEnv } from "../context";
import { BadInput } from "../lib/errors";
import { getSetting, setSetting } from "../lib/settings";
import { LOCALE_SETTING, lmsg, normalizeLocale, rememberDeploymentLocale } from "../i18n";

export function mountLocale(app: Hono<HonoEnv>) {
  app.get("/settings/locale", async (c) => {
    const v = await getSetting(c.get("database"), LOCALE_SETTING);
    return c.json({ locale: normalizeLocale(v) });
  });

  app.put("/settings/locale", async (c) => {
    const body = await c.req.json().catch(() => null);
    const locale = normalizeLocale(body?.locale);
    if (!locale) throw new BadInput(lmsg("locale.unknownLanguage"));
    const database = c.get("database");
    await setSetting(database, LOCALE_SETTING, locale);
    rememberDeploymentLocale(database, locale);
    return c.json({ locale });
  });
}
