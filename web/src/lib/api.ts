import { CSRF_COOKIE, CSRF_HEADER } from "@edgemind/shared";
import { getLocale, hasSavedLocale, isLocale, localeHeaders, LOCALE_STORAGE_KEY, t, translateText, type Locale } from "@/i18n";

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public body?: unknown) {
    super(message);
  }
}

function readCookie(name: string): string | undefined {
  return document.cookie.split("; ").find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);
}

/** fetch wrapper: JSON in/out, same-origin cookies, CSRF double-submit header on mutations. */
export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = init.method ?? "GET";
  const headers: Record<string, string> = { ...localeHeaders() };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET" && method !== "HEAD") {
    const token = readCookie(CSRF_COOKIE);
    if (token) headers[CSRF_HEADER] = decodeURIComponent(token);
  }
  const res = await fetch(`/api${path}`, {
    method,
    headers,
    credentials: "same-origin",
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let data: any = undefined;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    /* non-JSON */
  }
  if (!res.ok) {
    if (res.status === 401 && path !== "/auth/login") window.dispatchEvent(new Event("em:unauthorized"));
    throw new ApiError(res.status, data?.error ?? "http_error", translateText(data?.message) ?? t("api.requestFailedHttp", { status: res.status }), data);
  }
  return data as T;
}

/** Headers for a hand-made mutation request (CSRF double-submit), plus the UI language header when one was picked. */
export function csrfHeaders(): Record<string, string> {
  const token = readCookie(CSRF_COOKIE);
  return { ...localeHeaders(), ...(token ? { [CSRF_HEADER]: decodeURIComponent(token) } : {}) };
}

/** Stores the language for the whole deployment (server messages, schedules, A2A…). Best effort: never blocks a switch. */
export async function saveDeploymentLocale(locale: Locale): Promise<void> {
  await Promise.race([api("/settings/locale", { method: "PUT", body: { locale } }).catch(() => undefined), new Promise((r) => setTimeout(r, 3000))]);
}

/**
 * A browser with no language of its own adopts the one chosen for the deployment (from another browser), once.
 * Old servers without the endpoint, network errors and "never chosen" (null) leave everything as it is.
 */
export async function adoptDeploymentLocale(): Promise<void> {
  if (hasSavedLocale()) return;
  const r = await api<{ locale: string | null }>("/settings/locale").catch(() => null);
  const locale = r?.locale;
  if (!isLocale(locale) || locale === getLocale()) return;
  try {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    return; // can't persist: stay as is rather than reload forever
  }
  window.location.reload();
}

/** Raw-body POST (e.g. a zip upload) with the CSRF header; JSON response. */
export async function apiUpload<T>(path: string, body: Blob, contentType: string): Promise<T> {
  const token = readCookie(CSRF_COOKIE);
  const headers: Record<string, string> = { "content-type": contentType, ...localeHeaders() };
  if (token) headers[CSRF_HEADER] = decodeURIComponent(token);
  const res = await fetch(`/api${path}`, { method: "POST", headers, credentials: "same-origin", body });
  const data: any = await res.json().catch(() => undefined);
  if (!res.ok) throw new ApiError(res.status, data?.error ?? "http_error", translateText(data?.message) ?? t("api.requestFailedHttp", { status: res.status }), data);
  return data as T;
}
