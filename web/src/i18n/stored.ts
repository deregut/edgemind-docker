/**
 * Display of system-generated text the server stored in the database — default conversation titles, title prefixes,
 * default token names, knowledge-base image placeholders — written by older versions (or by this one while the UI was
 * in zh-TW). The rows are never rewritten: in a non-zh-TW UI, text that matches one of the exact zh-TW defaults below
 * is shown in the active language at render time; anything else (user-typed titles, names, content) is shown as is.
 * In zh-TW nothing changes. See docs/i18n.md → "Stored system-generated text".
 */
import zhTW from "./locales/zh-TW";
import { SOURCE_LOCALE, getLocale, t, type MessageKey } from "./index";

type Kind = "title" | "tokenName";

/** Exact stored values → key. */
const EXACT: Record<Kind, MessageKey[]> = {
  title: ["stored.newChat", "stored.scheduledTask", "stored.remoteConsole"],
  tokenName: ["stored.a2aClient", "stored.consoleToken"],
};
/** Title prefixes with a `{param}` tail (the user's own text inside is kept as is). */
const PATTERNS: MessageKey[] = ["stored.scheduleTitle", "stored.taskTitle", "stored.groupTitle"];

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function compile(key: MessageKey, flags = "") {
  const names: string[] = [];
  const src = zhTW[key].split(/(\{[\w$]+\})/).map((p) => {
    const m = /^\{([\w$]+)\}$/.exec(p);
    if (!m) return esc(p);
    names.push(m[1]);
    // the last slot takes the rest of the text; earlier ones stop at the next literal part
    return "([\\s\\S]*?)";
  }).join("");
  return { key, names, re: new RegExp(flags.includes("g") ? src.replace(/\(\[\\s\\S\]\*\?\)/g, "([^\\]]*?)") : `^${src}$`, flags) };
}
let compiled: ReturnType<typeof compile>[] | null = null;
let image: ReturnType<typeof compile> | null = null;

/** A stored title / token name in the active UI language when it is one of the known system-generated defaults. */
export function storedText(text: string | null | undefined, kind: Kind = "title"): string | null | undefined {
  if (!text || getLocale() === SOURCE_LOCALE) return text;
  for (const key of EXACT[kind]) if (text === zhTW[key]) return t(key);
  if (kind !== "title") return text;
  compiled ??= PATTERNS.map((k) => compile(k));
  for (const p of compiled) {
    const m = p.re.exec(text);
    if (!m) continue;
    const params: Record<string, string> = {};
    p.names.forEach((n, i) => (params[n] = m[i + 1]));
    return t(p.key, params);
  }
  return text;
}

/** Knowledge-base chunk text: the zh-TW image placeholders written by older parsers, shown in the active language. */
export function storedContent(text: string): string {
  if (!text || getLocale() === SOURCE_LOCALE) return text;
  image ??= compile("stored.imagePlaceholder", "g");
  return text.replace(image.re, (_all, alt: string) => t("stored.imagePlaceholder", { alt }));
}
