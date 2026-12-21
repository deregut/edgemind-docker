/**
 * Backup passphrase encryption (WebCrypto only, works on Node / Netlify / Vercel / Cloudflare Workers).
 * PBKDF2-SHA256 (100 000 iterations: the Cloudflare Workers WebCrypto cap) → AES-256-GCM.
 * Field format: `bk1.<iv b64>.<ciphertext+tag b64>`; the AAD is the field's own context (table / column / row id), so a
 * value cannot be moved to another row or column of the backup undetected.
 */
import type { BackupKdf } from "../../../shared/src/index";
import { b64decode, b64encode, PBKDF2_ITERATIONS, randomBytes } from "../lib/crypto";
import { LocalizedError, lmsg } from "../i18n";

const enc = new TextEncoder();
const dec = new TextDecoder();
const CHECK_TEXT = "edgemind-backup-check";
const CHECK_AAD = "edgemind-backup:check";

const cache = new Map<string, Promise<CryptoKey>>();

async function digest(s: string): Promise<string> {
  return b64encode(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s))));
}

/** Derive (and cache per isolate, keyed by a hash — never the passphrase itself) the AES key for a passphrase + salt. */
export async function backupKey(passphrase: string, saltB64: string, iterations = PBKDF2_ITERATIONS): Promise<CryptoKey> {
  const id = await digest(`${iterations}:${saltB64}:${passphrase}`);
  let k = cache.get(id);
  if (!k) {
    k = (async () => {
      const base = await crypto.subtle.importKey("raw", enc.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
      return crypto.subtle.deriveKey(
        { name: "PBKDF2", hash: "SHA-256", salt: b64decode(saltB64) as BufferSource, iterations },
        base,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
    })();
    if (cache.size > 16) cache.clear();
    cache.set(id, k);
    k.catch(() => cache.delete(id));
  }
  return k;
}

export async function backupEncrypt(plaintext: string, key: CryptoKey, aad: string): Promise<string> {
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource, additionalData: enc.encode(aad) }, key, enc.encode(plaintext));
  return `bk1.${b64encode(iv)}.${b64encode(new Uint8Array(ct))}`;
}

export async function backupDecrypt(payload: string, key: CryptoKey, aad: string): Promise<string> {
  const [v, iv, ct] = String(payload).split(".");
  if (v !== "bk1" || !iv || !ct) throw new LocalizedError(lmsg("backup.aSecretInTheBackup"));
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64decode(iv) as BufferSource, additionalData: enc.encode(aad) }, key, b64decode(ct) as BufferSource);
  return dec.decode(pt);
}

/** New KDF parameters (random salt) + the check value for this passphrase. */
export async function newKdf(passphrase: string): Promise<BackupKdf> {
  const salt = b64encode(randomBytes(16));
  const key = await backupKey(passphrase, salt);
  return { kdf: "PBKDF2-SHA256", iterations: PBKDF2_ITERATIONS, salt, cipher: "AES-256-GCM", check: await backupEncrypt(CHECK_TEXT, key, CHECK_AAD) };
}

/** Key for a backup's KDF parameters, or null when the passphrase is wrong. */
export async function openKdf(kdf: BackupKdf, passphrase: string): Promise<CryptoKey | null> {
  if (kdf.kdf !== "PBKDF2-SHA256" || kdf.cipher !== "AES-256-GCM") return null;
  const iterations = Number(kdf.iterations);
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > PBKDF2_ITERATIONS) return null;
  try {
    const key = await backupKey(passphrase, kdf.salt, iterations);
    return (await backupDecrypt(kdf.check, key, CHECK_AAD)) === CHECK_TEXT ? key : null;
  } catch {
    return null;
  }
}
