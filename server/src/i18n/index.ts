/**
 * Server-side message catalog. Every user-visible message the API returns or writes to the database has a stable id
 * (`kb.knowledgeBaseNotFound`); its zh-TW text lives in ./zh-TW.ts and is byte-for-byte the text this code used to
 * hard-code, so a deployment that never picks a language behaves exactly as before. Other languages (./en.ts) are
 * typed as complete catalogs, so a new zh-TW id without an English entry fails `npm run typecheck`.
 *
 * Locale resolution (see docs/i18n.md):
 *   - per request: the `X-EdgeMind-Locale` header (sent by the web UI only after the user picked a language), else
 *   - the deployment setting `ui_locale` (written by Settings → Appearance → Language), else
 *   - zh-TW.
 * `Accept-Language` is deliberately ignored: existing deployments must not change language because of a browser.
 * Background work (cron ticks, the console orchestrator, A2A peers…) has no UI header and uses the setting.
 *
 * Model-facing text (system prompts, tool descriptions, tool results and notices, transcript labels) lives in the
 * parallel prompt catalogs ./prompts.zh-TW.ts / ./prompts.en.ts (ids `prompt.*`), merged into the same lookup. Its zh-TW
 * text is byte-identical to what the server sent the model before; a run picks its language once (`runLocale`).
 */
import type { Context } from "hono";
import type { Database } from "../db/client";
import zhTW from "./zh-TW";
import en from "./en";
import promptsZhTW from "./prompts.zh-TW";
import promptsEn from "./prompts.en";

/** Ids of UI / API messages (./zh-TW.ts). */
export type UiMsgId = keyof typeof zhTW;
/** Ids of model-facing text (./prompts.zh-TW.ts). */
export type PromptId = keyof typeof promptsZhTW;
export type MsgId = UiMsgId | PromptId;
export type Catalog = Record<UiMsgId, string>;
export type PromptCatalog = Record<PromptId, string>;

export const LOCALES = ["zh-TW", "en"] as const;
export type Locale = (typeof LOCALES)[number];
/** Language used when nothing was chosen: no `X-EdgeMind-Locale` header and no `ui_locale` deployment setting. */
export let DEFAULT_LOCALE: Locale = "en";
/**
 * Test hook: the older server suites assert the zh-TW texts without sending a language, so their setup file
 * (test/setup-locale.ts) switches the fallback to zh-TW; test/default-locale.test.ts checks the real default (en).
 */
export function setDefaultLocaleForTests(locale: Locale): void {
  DEFAULT_LOCALE = locale;
}
/**
 * Language the catalogs are keyed on and that module-level constants (`pz`), thrown errors' `.message` and the
 * LLM clients' messages are written in. Internal only: it never decides what a user sees (that is DEFAULT_LOCALE).
 */
export const SOURCE_LOCALE: Locale = "zh-TW";
/** `settings` key holding the deployment's chosen UI language (absent ⇒ DEFAULT_LOCALE, en). No migration: it's just a new row. */
export const LOCALE_SETTING = "ui_locale";
/** Request header the web UI sends once the user has picked a language in this browser. */
export const LOCALE_HEADER = "x-edgemind-locale";

const zhAll: Record<MsgId, string> = { ...zhTW, ...promptsZhTW };
const catalogs: Record<Locale, Record<MsgId, string>> = { "zh-TW": zhAll, en: { ...en, ...promptsEn } };

/** "en", "en-US" → en; "zh-TW", "zh-Hant…" → zh-TW; anything else → null. */
export function normalizeLocale(v: unknown): Locale | null {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  if (s === "en" || s.startsWith("en-")) return "en";
  if (s === "zh-tw" || s === "zh-hant" || s.startsWith("zh-hant-") || s === "zh") return "zh-TW";
  return null;
}

export type MsgParams = Record<string, unknown>;

/** A catalog message not yet rendered. `String(m)` / JSON give the zh-TW text (today's behavior). */
export class Msg {
  constructor(
    readonly id: MsgId,
    readonly params?: MsgParams,
  ) {}
  toString(): string {
    return t(SOURCE_LOCALE, this.id, this.params);
  }
  toJSON(): string {
    return this.toString();
  }
}

export const lmsg = (id: MsgId, params?: MsgParams) => new Msg(id, params);

/**
 * An Error whose `message` is the zh-TW text (unchanged for logs, tool results and anything else that reads it) and
 * which remembers its catalog message, so an HTTP response can render it in the request's language.
 */
export class LocalizedError extends Error {
  readonly i18n?: Msg;
  constructor(message?: string | Msg, options?: { cause?: unknown }) {
    super(message instanceof Msg ? message.toString() : message, options);
    if (message instanceof Msg) this.i18n = message;
  }
}

/** Several messages / strings joined with `sep` (rendered in the locale of the message they are a parameter of). */
export class MsgList {
  constructor(
    readonly items: readonly (string | Msg)[],
    readonly sep: string | Msg,
  ) {}
  toString(): string {
    return this.items.map(String).join(String(this.sep));
  }
}

function renderValue(locale: Locale, v: unknown): string {
  if (v instanceof Msg) return t(locale, v.id, v.params);
  if (v instanceof MsgList) return v.items.map((x) => renderValue(locale, x)).join(renderValue(locale, v.sep));
  if (v instanceof Error) return errorText(locale, v);
  return String(v);
}

/** Renders a catalog message. Missing in `locale` → zh-TW; unknown id → the id itself. `{name}` = String(param). */
export function t(locale: Locale | null | undefined, id: MsgId, params?: MsgParams): string {
  locale ??= DEFAULT_LOCALE;
  const text = catalogs[locale]?.[id] ?? zhAll[id] ?? id;
  if (!params || !text.includes("{")) return text;
  return text.replace(/\{([\w$]+)\}/g, (raw, name: string) => (name in params ? renderValue(locale, params[name]) : raw));
}

/** zh-TW rendering (the default text). For places that have no locale (yet) but should come from the catalog. */
export const tz = (id: MsgId, params?: MsgParams) => t(SOURCE_LOCALE, id, params);

// ---- model-facing text ----

/** `t` for prompt text (same function; a separate name so call sites read as model-facing and never clash with locals). */
export const pt = t;

/** zh-TW text of module-level prompt constants (tool descriptions…), remembered so `localizeStatic` can swap it later. */
const statics = new Map<string, { id: MsgId; params?: MsgParams }>();

/**
 * A module-level prompt constant: returns the zh-TW text (so the value is exactly what it always was) and records it, so
 * the same text can be rendered in another language where it is used (`localizeStatic`, `localizeToolDefs`).
 */
export function pz(id: MsgId, params?: MsgParams): string {
  const s = t(SOURCE_LOCALE, id, params);
  if (!statics.has(s)) statics.set(s, { id, params });
  return s;
}

/**
 * Language of built-in tool definitions (descriptions and parameter descriptions sent to the model, GET /tools) and of
 * all skill text (built-in skills, the system prompt's skills section, skill tool definitions), whatever the UI / run
 * locale. Tool results, notices and the rest of the system prompt still follow the run locale.
 */
export const TOOL_DEF_LOCALE: Locale = "en";
export const SKILL_LOCALE: Locale = "en";

/** `s` in `locale` when it is a recorded prompt constant (see `pz`); any other text (user / MCP data) is returned as is. */
export function localizeStatic(locale: Locale, s: string): string {
  if (locale === SOURCE_LOCALE) return s;
  const hit = statics.get(s);
  return hit ? t(locale, hit.id, hit.params) : s;
}

/** A JSON schema with every `description` that is a recorded prompt constant rendered in `locale` (keys untouched). */
export function localizeSchema<T>(locale: Locale, schema: T): T {
  if (locale === SOURCE_LOCALE || !schema || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) return schema.map((x) => localizeSchema(locale, x)) as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    out[k] = k === "description" && typeof v === "string" ? localizeStatic(locale, v) : localizeSchema(locale, v);
  }
  return out as T;
}

/**
 * Text produced deep inside a layer that has no locale (the LLM clients), matched against the zh-TW templates of `ids`
 * and re-rendered in `locale` with the captured parts. Unmatched text (provider messages…) is returned unchanged.
 */
export function localizeKnown(locale: Locale, text: string, ids: readonly MsgId[]): string {
  if (locale === SOURCE_LOCALE || !text) return text;
  for (const id of ids) {
    const zh = zhAll[id];
    if (!zh) continue;
    const names: string[] = [];
    const re = new RegExp(
      "^" + zh.split(/(\{[\w$]+\})/).map((p) => {
        const m = /^\{([\w$]+)\}$/.exec(p);
        if (m) {
          names.push(m[1]);
          return "([\\s\\S]*?)";
        }
        return p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      }).join("") + "$",
    );
    const hit = re.exec(text);
    if (!hit) continue;
    const params: MsgParams = {};
    names.forEach((n, i) => (params[n] = hit[i + 1]));
    return t(locale, id, params);
  }
  return text;
}

/** Text of a string / Msg in `locale`. */
export function render(locale: Locale, m: string | Msg): string {
  return m instanceof Msg ? t(locale, m.id, m.params) : m;
}

/** User-facing text of a thrown value: its catalog message in `locale` when it has one, else its `message`. */
export function errorText(locale: Locale, e: unknown): string {
  const m = (e as { i18n?: unknown } | null)?.i18n;
  if (m instanceof Msg) return t(locale, m.id, m.params);
  if (e instanceof Error) return e.message;
  return String(e);
}

/** A thrown value's catalog message when it has one (to re-throw it as another error type), else its text. */
export function messageOf(e: unknown): string | Msg {
  const m = (e as { i18n?: unknown } | null)?.i18n;
  if (m instanceof Msg) return m;
  return e instanceof Error ? e.message : String(e);
}

// ---- deployment setting (cached per isolate) ----

const CACHE_MS = 30_000;
const cache = new WeakMap<object, { at: number; value: Locale }>();

/** The deployment's UI language from `settings.ui_locale`; DEFAULT_LOCALE (en) when unset or unreadable. */
export async function deploymentLocale(database: Database): Promise<Locale> {
  const hit = cache.get(database);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  let value: Locale = DEFAULT_LOCALE;
  try {
    const rows = await database.query<{ value: unknown }>("SELECT value FROM settings WHERE key = $1 LIMIT 1", [LOCALE_SETTING]);
    value = normalizeLocale(rows[0]?.value) ?? DEFAULT_LOCALE;
  } catch {
    value = DEFAULT_LOCALE; // never let a language lookup break a request
  }
  cache.set(database, { at: Date.now(), value });
  lastSeen = value;
  return value;
}

/**
 * The deployment language this isolate last read or wrote, or null before any request reached the database. Only for
 * answers given before the database is touched (the idle cron tick), which must not wake the database to look it up.
 */
let lastSeen: Locale | null = null;
export const lastSeenDeploymentLocale = (): Locale | null => lastSeen;

/** Updates this isolate's cached deployment locale right after a write. */
export function rememberDeploymentLocale(database: Database, value: Locale): void {
  cache.set(database, { at: Date.now(), value });
  lastSeen = value;
}

// ---- per-request ----

type AnyCtx = Context<any>;

export function headerLocale(c: AnyCtx): Locale | null {
  try {
    return normalizeLocale(c.req.header(LOCALE_HEADER));
  } catch {
    return null;
  }
}

/** Locale of this request: resolved by the app middleware; before it (status / env errors) only the header counts. */
export function requestLocale(c: AnyCtx): Locale {
  let v: unknown;
  try {
    v = c.get("locale");
  } catch {
    v = undefined;
  }
  return (v as Locale | undefined) ?? headerLocale(c) ?? DEFAULT_LOCALE;
}

/** Catalog text in the request's language. */
export const tr = (c: AnyCtx, id: MsgId, params?: MsgParams) => t(requestLocale(c), id, params);

// ---- stored system-generated text ----

/** Default titles / title prefixes the server writes into `conversations.title` (zh-TW in older versions). */
const STORED_TITLE_IDS: readonly MsgId[] = ["chat.newChat", "chat.scheduledTask", "agentApi.remoteConsole", "schedules.schedule", "console.task", "console.group"];

/**
 * A stored conversation title shown in `locale` when it is one of the server's own defaults (e.g. `新對話`,
 * `[排程] 名稱`) — for exports rendered on the server. The database row is never changed; user-typed titles and the
 * user's text inside a prefix are kept as is. zh-TW: unchanged.
 */
export const storedTitle = (locale: Locale, title: string): string => localizeKnown(locale, title, STORED_TITLE_IDS);
