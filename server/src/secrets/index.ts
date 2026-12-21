/**
 * Secrets vault (M11a): named values AES-GCM encrypted in the DB (AAD `secret:{id}`), each bound to the hostnames it
 * may be sent to. Only http_request reads values (server-side `{{secret:NAME}}` substitution); the API and the model
 * only ever see names, masked previews and allowed domains.
 */
import { asc, eq, inArray } from "drizzle-orm";
import { normalizeSecretName, parseAllowedDomains, SECRET_NAME_PATTERN, type SecretDTO } from "../../../shared/src/index";
import type { Database } from "../db/client";
import { secrets } from "../db/schema";
import { decryptSecret, encryptSecret, maskSecret } from "../lib/crypto";
import { BadInput } from "../lib/errors";
import { lmsg, Msg, MsgList, pt, type Locale } from "../i18n";

export type SecretRow = typeof secrets.$inferSelect;

export const SECRET_NAME_RE = SECRET_NAME_PATTERN;
export const SECRET_REF_RE = /\{\{\s*secret:([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}/g;
const MAX_VALUE = 16_384;
const MAX_DOMAINS = 50;

export const aadOf = (id: string) => `secret:${id}`;

export function toSecretDTO(r: SecretRow): SecretDTO {
  return {
    id: r.id, name: r.name, preview: r.valuePreview, allowedDomains: r.allowedDomains ?? [], description: r.description,
    createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
  };
}

/**
 * Hostname patterns: `api.example.com`, `*.example.com` (any subdomain depth, not the apex). Lowercased, deduped.
 * URL decoration a user may type (`https://api.e2b.app/`, `api.e2b.app:443`) is stripped; anything else is rejected.
 */
export function normalizeDomains(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) && typeof v !== "string") throw new BadInput(lmsg("secrets.alloweddomainsMustBeAnArray"));
  const { domains, errors } = parseAllowedDomains(v);
  if (errors.length) throw new BadInput(lmsg("secrets.domainErrors", { list: new MsgList(errors.map(domainProblem), lmsg("secrets.domainErrorSep")) }));
  if (domains.length > MAX_DOMAINS) throw new BadInput(lmsg("secrets.atMostDomains", { n: MAX_DOMAINS }));
  return domains;
}

export function hostAllowed(host: string, patterns: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return patterns.some((p) => (p.startsWith("*.") ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p));
}

/** Same normalization as the settings UI (NFKC, invisible characters removed, trimmed), so the stored name is exactly what the list shows. */
function validateName(v: unknown): string {
  const { name, error } = normalizeSecretName(v);
  if (error) throw new BadInput(nameProblem(name, error));
  return name;
}

/**
 * The shared validator (also used by the settings UI) returns zh-TW text; rebuild the same message from the catalog so
 * API callers get it in the deployment's language. zh-TW renders byte-identical to `error` (falls back to it if not).
 */
function nameProblem(name: string, error: string): string | Msg {
  let m: Msg;
  if (!name) m = lmsg("secrets.enterANameEG");
  else {
    const bad = [...new Set([...name].filter((ch) => !/[A-Za-z0-9_]/.test(ch)))].map((ch) => (/\s/.test(ch) ? lmsg("secrets.nameCharSpace") : lmsg("secrets.nameCharQuoted", { ch })));
    const why = bad.length ? lmsg("secrets.nameCannotContain", { chars: new MsgList(bad, lmsg("secrets.nameCharSep")) }) : /^[0-9]/.test(name) ? lmsg("secrets.nameStartsWithDigit") : name.length > 64 ? lmsg("secrets.nameTooLong") : "";
    m = lmsg("secrets.nameRules", { why });
  }
  return m.toString() === error ? m : error;
}

function domainProblem(raw: string): string | Msg {
  const inv = /^無效的網域：([\s\S]*)（請填主機名稱，例如 api\.e2b\.app 或 \*\.example\.com）$/.exec(raw);
  const wide = /^萬用字元網域太寬：([\s\S]*)（至少要像 \*\.example\.com）$/.exec(raw);
  const m = inv ? lmsg("secrets.invalidDomain", { d: inv[1] }) : wide ? lmsg("secrets.wildcardDomainTooBroad", { d: wide[1] }) : null;
  return m && m.toString() === raw ? m : raw;
}

function validateValue(v: unknown): string {
  if (typeof v !== "string" || !v.length) throw new BadInput(lmsg("secrets.enterTheSecretValue"));
  if (v.length > MAX_VALUE) throw new BadInput(lmsg("secrets.theSecretValueIsToo", { n: MAX_VALUE }));
  if (v.length < 4) throw new BadInput(lmsg("secrets.theSecretValueNeedsAt"));
  return v;
}

export async function listSecrets(database: Database): Promise<SecretRow[]> {
  return database.db.select().from(secrets).orderBy(asc(secrets.name));
}

export async function createSecret(database: Database, key: Uint8Array, body: any): Promise<SecretRow> {
  const name = validateName(body?.name);
  const value = validateValue(body?.value);
  const allowedDomains = normalizeDomains(body?.allowedDomains);
  const description = String(body?.description ?? "").trim().slice(0, 500);
  const [dup] = await database.db.select({ id: secrets.id }).from(secrets).where(eq(secrets.name, name)).limit(1);
  if (dup) throw new BadInput(lmsg("secrets.aSecretNamedAlreadyExists", { name }));
  const id = crypto.randomUUID();
  const [row] = await database.db.insert(secrets).values({
    id, name, valueEnc: await encryptSecret(value, key, aadOf(id)), valuePreview: maskSecret(value), allowedDomains, description,
  }).returning();
  return row;
}

export async function updateSecret(database: Database, key: Uint8Array, id: string, body: any): Promise<SecretRow | undefined> {
  const [cur] = await database.db.select().from(secrets).where(eq(secrets.id, id)).limit(1);
  if (!cur) return undefined;
  const patch: Partial<typeof secrets.$inferInsert> = { updatedAt: new Date() };
  if (body?.name !== undefined) {
    const name = validateName(body.name);
    if (name !== cur.name) {
      const [dup] = await database.db.select({ id: secrets.id }).from(secrets).where(eq(secrets.name, name)).limit(1);
      if (dup) throw new BadInput(lmsg("secrets.aSecretNamedAlreadyExists", { name }));
    }
    patch.name = name;
  }
  if (body?.value !== undefined && body.value !== "") {
    const value = validateValue(body.value);
    patch.valueEnc = await encryptSecret(value, key, aadOf(id));
    patch.valuePreview = maskSecret(value);
  }
  if (body?.allowedDomains !== undefined) patch.allowedDomains = normalizeDomains(body.allowedDomains);
  if (body?.description !== undefined) patch.description = String(body.description ?? "").trim().slice(0, 500);
  const [row] = await database.db.update(secrets).set(patch).where(eq(secrets.id, id)).returning();
  return row;
}

export async function deleteSecret(database: Database, id: string): Promise<boolean> {
  const r = await database.db.delete(secrets).where(eq(secrets.id, id)).returning({ id: secrets.id });
  return r.length > 0;
}

/** Names referenced as `{{secret:NAME}}` anywhere in `text`. */
export function referencedNames(text: string): string[] {
  return [...new Set([...text.matchAll(SECRET_REF_RE)].map((m) => m[1]))];
}

export interface LoadedSecret {
  name: string;
  value: string;
  allowedDomains: string[];
}

export async function loadSecrets(database: Database, key: Uint8Array, names: string[]): Promise<Map<string, LoadedSecret>> {
  const out = new Map<string, LoadedSecret>();
  if (!names.length) return out;
  const rows = await database.db.select().from(secrets).where(inArray(secrets.name, names));
  for (const r of rows) out.set(r.name, { name: r.name, value: await decryptSecret(r.valueEnc, key, aadOf(r.id)), allowedDomains: r.allowedDomains ?? [] });
  return out;
}

/**
 * Error for `{{secret:NAME}}` references with no saved secret: says plainly whether the vault is EMPTY (nothing was
 * ever saved, or it was saved on another deployment / database) or which names DO exist (a name mismatch), with a
 * case-insensitive near match when there is one.
 */
export async function missingSecretsMessage(database: Database, missing: string[], locale?: Locale): Promise<string> {
  const existing = (await database.db.select({ name: secrets.name }).from(secrets).orderBy(asc(secrets.name))).map((r) => r.name);
  const head = pt(locale, "prompt.secrets.index.secretNotFound", { missing: missing.join(pt(locale, "prompt.common.sep")) });
  if (!existing.length) {
    return pt(locale, "prompt.secrets.index.settingsSecretsCurrentlyHasNo", { head, missing: missing[0] });
  }
  const near = missing.flatMap((m) => existing.filter((e) => e.toLowerCase() === m.toLowerCase() || e.replace(/_/g, "").toLowerCase() === m.replace(/_/g, "").toLowerCase()).map((e) => `${m} → ${e}`));
  const shown = existing.slice(0, 30).join(pt(locale, "prompt.common.sep")) + (existing.length > 30 ? pt(locale, "prompt.secrets.index.andMore", { existing: existing.length }) : "");
  return pt(locale, "prompt.secrets.index.namesMustMatchExactlyCase", { head, shown, near: near.length ? pt(locale, "prompt.secrets.index.didYouMean", { near: near.join(pt(locale, "prompt.common.sep")) }) : "", missing: missing.join(pt(locale, "prompt.common.sep")) });
}

/** Hint appended when `host` is refused although a pattern looks like it was meant to cover it. */
export function domainMismatchHint(host: string, patterns: string[], locale?: Locale): string {
  const h = host.toLowerCase();
  const parent = patterns.find((p) => !p.startsWith("*.") && h.endsWith(`.${p}`));
  return parent ? pt(locale, "prompt.secrets.index.onlyMatchesThatHostItself", { parent, host, host3: host, parent4: parent }) : "";
}

/**
 * System-prompt section: the configured secret NAMES + allowed domains (never values), worded so the model knows
 * they are ready to use and how. `httpUnavailable` (why http_request is not offered in this run, e.g. plan mode or a
 * project tool list without it) is stated plainly so the model reports the real reason instead of guessing.
 */
export async function secretsSection(database: Database, opts: { httpUnavailable?: string | null; locale?: Locale } = {}): Promise<string> {
  const locale = opts.locale;
  const rows = await listSecrets(database);
  if (!rows.length) return "";
  const lines = rows.slice(0, 100).map((r) => {
    const desc = r.description ? pt(locale, "prompt.common.sep4", { description: r.description.slice(0, 200) }) : "";
    return r.allowedDomains?.length
      ? pt(locale, "prompt.secrets.index.setUpAndReadyTo", { name: r.name, desc, allowedDomains: r.allowedDomains.join(pt(locale, "prompt.common.sep")) })
      : pt(locale, "prompt.secrets.index.theValueIsSavedBut", { name: r.name, desc, name3: r.name });
  });
  const head = [
    pt(locale, "prompt.secrets.index.theUserHasSetUp"),
    pt(locale, "prompt.secrets.index.howToUseWhenCalling"),
    pt(locale, "prompt.secrets.index.youCanTSeeThe"),
  ];
  if (opts.httpUnavailable) {
    head.push(pt(locale, "prompt.secrets.index.noteHttpRequestCanT", { httpUnavailable: opts.httpUnavailable }));
  }
  return `${head.join("\n")}\n${lines.join("\n")}`;
}

/** Replace every occurrence of the values (raw, URL-encoded, base64, JSON-escaped) with `[已遮蔽:NAME]`. */
export function makeRedactor(list: { name: string; value: string }[], locale?: Locale): (s: string) => string {
  const pairs: [string, string][] = [];
  for (const { name, value } of list) {
    if (!value || value.length < 4) continue;
    const tag = pt(locale, "prompt.secrets.index.masked", { name });
    const variants = new Set<string>([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]);
    try {
      variants.add(btoa(value));
    } catch {
      /* non-latin1 */
    }
    for (const v of variants) if (v.length >= 4) pairs.push([v, tag]);
  }
  pairs.sort((a, b) => b[0].length - a[0].length);
  return (s: string) => {
    let out = s;
    for (const [v, tag] of pairs) if (out.includes(v)) out = out.split(v).join(tag);
    return out;
  };
}
