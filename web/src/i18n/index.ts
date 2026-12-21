/**
 * Minimal in-house i18n: flat message dictionaries, `{name}` interpolation and a small ICU-style plural
 * (`{count, plural, one {# file} other {# files}}`). English is the default (DEFAULT_LOCALE) when the browser and the
 * deployment never picked a language. zh-TW is the source dictionary (it defines the key set, ships in the main bundle
 * and is the fallback for a missing key or a dictionary that fails to load); other dictionaries are lazy-loaded.
 *
 * The locale is resolved once at startup (top-level await below, before any component module evaluates), so plain
 * `t()` calls — including module-level label tables — always see the active language. Switching language saves the
 * preference and reloads the page; see docs/i18n.md.
 */
import zhTW from "./locales/zh-TW";

export type MessageKey = keyof typeof zhTW;
export type Messages = Record<MessageKey, string>;
export type Params = Record<string, string | number | boolean | null | undefined>;

export const LOCALES = [
  { id: "en", label: "English", htmlLang: "en" },
  { id: "zh-TW", label: "正體中文", htmlLang: "zh-Hant-TW" },
] as const;
export type Locale = (typeof LOCALES)[number]["id"];
/** Language shown when neither this browser nor the deployment picked one. */
export const DEFAULT_LOCALE: Locale = "en";
/** The dictionary bundled with the app and used as the fallback (see the header comment). */
export const SOURCE_LOCALE: Locale = "zh-TW";
export const LOCALE_STORAGE_KEY = "em-locale";

/** Extra dictionaries, loaded on demand, with their translations of zh-TW text produced outside web/src (see translateText). */
type LocaleModule = { default: Partial<Messages>; textTranslations?: Record<string, string> };
const loaders: Record<Exclude<Locale, "zh-TW">, () => Promise<LocaleModule>> = {
  en: () => import("./locales/en"),
};

let current: Locale = SOURCE_LOCALE;
let dict: Partial<Messages> = zhTW;
let textExact: Record<string, string> = {};
let textPatterns: { re: RegExp; names: string[]; out: string }[] = [];

export function isLocale(v: unknown): v is Locale {
  return LOCALES.some((l) => l.id === v);
}

export function getLocale(): Locale {
  return current;
}

/** Saved preference, or DEFAULT_LOCALE (en). (No navigator.language auto-detect on purpose.) */
export function savedLocale(): Locale {
  try {
    const v = typeof localStorage !== "undefined" ? localStorage.getItem(LOCALE_STORAGE_KEY) : null;
    return isLocale(v) ? v : DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

/** True when the user picked a language in this browser (otherwise the deployment's choice may be adopted). */
export function hasSavedLocale(): boolean {
  try {
    return isLocale(typeof localStorage !== "undefined" ? localStorage.getItem(LOCALE_STORAGE_KEY) : null);
  } catch {
    return false;
  }
}

/** Header name the server reads for the language of its messages (server/src/i18n). */
export const LOCALE_HEADER = "X-EdgeMind-Locale";

/**
 * `{ "X-EdgeMind-Locale": … }` once the user picked a language in this browser; nothing otherwise, so the server
 * falls back to the deployment setting (absent ⇒ en) exactly as it would for any other client.
 */
export function localeHeaders(): Record<string, string> {
  return hasSavedLocale() ? { [LOCALE_HEADER]: savedLocale() } : {};
}

/** Activates a locale (loads its dictionary if needed). Falls back to zh-TW if the dictionary can't be loaded. */
export async function loadLocale(locale: Locale): Promise<void> {
  if (locale === SOURCE_LOCALE) {
    current = SOURCE_LOCALE;
    dict = zhTW;
    setTextTranslations({});
  } else {
    try {
      const m = await loaders[locale as Exclude<Locale, "zh-TW">]();
      current = locale;
      dict = m.default;
      setTextTranslations(m.textTranslations ?? {});
    } catch (e) {
      console.error(`[i18n] failed to load ${locale}, falling back to ${SOURCE_LOCALE}`, e);
      current = SOURCE_LOCALE;
      dict = zhTW;
      setTextTranslations({});
    }
  }
  if (typeof document !== "undefined") document.documentElement.lang = LOCALES.find((l) => l.id === current)!.htmlLang;
}

/**
 * Saves the preference and reloads, so every string (module-level tables included) is rebuilt in the new language.
 * (The Settings page also stores it on the server first: see `saveDeploymentLocale` in lib/api.ts.)
 */
export function setLocale(locale: Locale): void {
  try {
    if (locale === DEFAULT_LOCALE) localStorage.removeItem(LOCALE_STORAGE_KEY);
    else localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    /* storage unavailable: the choice can't persist */
  }
  window.location.reload();
}

const warned = new Set<string>();

/** Translate `key`; missing in the active locale → zh-TW text; missing everywhere → the key itself. */
export function t(key: MessageKey, params?: Params): string {
  let msg = dict[key] ?? (zhTW as Messages)[key];
  if (msg === undefined) {
    if (import.meta.env?.DEV && !warned.has(key)) {
      warned.add(key);
      console.warn(`[i18n] missing key: ${key}`);
    }
    msg = key;
  }
  return format(msg, params, current);
}

const pluralCache = new Map<string, Intl.PluralRules>();
function pluralCategory(locale: string, n: number): string {
  let pr = pluralCache.get(locale);
  if (!pr) pluralCache.set(locale, (pr = new Intl.PluralRules(locale)));
  return pr.select(n);
}

/** `{name}` substitution plus `{name, plural, =0 {…} one {…} other {…}}` (with `#` = the number). Unknown params stay as-is. */
export function format(msg: string, params: Params | undefined, locale: string = current): string {
  if (!params || !msg.includes("{")) return msg;
  let out = "";
  let i = 0;
  while (i < msg.length) {
    const open = msg.indexOf("{", i);
    if (open < 0) break;
    out += msg.slice(i, open);
    const close = matchBrace(msg, open);
    if (close < 0) {
      out += msg.slice(open);
      i = msg.length;
      break;
    }
    out += formatArg(msg.slice(open + 1, close), msg.slice(open, close + 1), params, locale);
    i = close + 1;
  }
  return out + msg.slice(i);
}

function matchBrace(s: string, open: number): number {
  let depth = 0;
  for (let j = open; j < s.length; j++) {
    if (s[j] === "{") depth++;
    else if (s[j] === "}" && --depth === 0) return j;
  }
  return -1;
}

function formatArg(body: string, raw: string, params: Params, locale: string): string {
  const m = /^\s*([\w$]+)\s*(?:,\s*plural\s*,([\s\S]*))?$/.exec(body);
  if (!m || !(m[1] in params)) return raw;
  const value = params[m[1]];
  if (m[2] === undefined) return value === null || value === undefined ? "" : String(value);
  const n = Number(value);
  const options = new Map<string, string>();
  const optRe = /\s*(=\d+|zero|one|two|few|many|other)\s*\{/g;
  let rest = m[2];
  let mm: RegExpExecArray | null;
  while ((mm = optRe.exec(rest))) {
    const start = mm.index + mm[0].length - 1;
    const end = matchBrace(rest, start);
    if (end < 0) break;
    options.set(mm[1], rest.slice(start + 1, end));
    optRe.lastIndex = end + 1;
  }
  const chosen = options.get(`=${n}`) ?? options.get(pluralCategory(locale, n)) ?? options.get("other") ?? "";
  return format(chosen.replace(/#/g, String(value)), params, locale);
}

function setTextTranslations(table: Record<string, string>) {
  textExact = {};
  textPatterns = [];
  for (const [zh, out] of Object.entries(table)) {
    if (!/\{[\w$]+\}/.test(zh)) {
      textExact[zh] = out;
      continue;
    }
    const names: string[] = [];
    const src = zh
      .split(/(\{[\w$]+\})/)
      .map((part) => {
        const p = /^\{([\w$]+)\}$/.exec(part);
        if (!p) return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        names.push(p[1]);
        return "([\\s\\S]*?)";
      })
      .join("");
    textPatterns.push({ re: new RegExp(`^${src}$`), names, out });
  }
}

/**
 * zh-TW text produced outside web/src — API error/status messages and @edgemind/shared labels — is translated by
 * its exact wording, or by a pattern with `{param}` slots such as "登入失敗次數過多，請 {n} 分鐘後再試" (a captured
 * value that is itself a known exact text is translated too). Unknown text, and everything in zh-TW, passes through.
 */
export function translateText(text: string): string;
export function translateText(text: string | null | undefined): string | null | undefined;
export function translateText(text: string | null | undefined): string | null | undefined {
  if (current === SOURCE_LOCALE || !text) return text;
  const exact = textExact[text];
  if (exact !== undefined) return exact;
  for (const p of textPatterns) {
    const m = p.re.exec(text);
    if (!m) continue;
    const params: Params = {};
    p.names.forEach((n, i) => (params[n] = textExact[m[i + 1]] ?? m[i + 1]));
    return format(p.out, params);
  }
  return text;
}

// Resolve the saved locale before any importer evaluates (module-level label tables call t()).
await loadLocale(savedLocale());
