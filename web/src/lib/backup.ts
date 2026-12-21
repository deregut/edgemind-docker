/**
 * Browser side of 備份與還原: zip writer / reader (fflate) and the HTTP transport for the shared orchestrator
 * (@edgemind/shared runBackupExport / runBackupImport). The server never builds or receives the whole archive.
 */
import { Zip, ZipDeflate, ZipPassThrough, unzipSync } from "fflate";
import type { ArchiveReader, ArchiveWriter, BackupTransport } from "@edgemind/shared";
import { api, ApiError, csrfHeaders } from "./api";
import { t, localeHeaders } from "@/i18n";

export const browserTransport: BackupTransport = {
  post: <T,>(path: string, body: unknown) => api<T>(path, { method: "POST", body }),
  async download(url) {
    const res = await fetch(url, { credentials: "omit" });
    if (res.status === 404) return null;
    if (!res.ok) throw new ApiError(res.status, "s3_error", t("backup.fileDownloadFailedHttp", { status: res.status }));
    return new Uint8Array(await res.arrayBuffer());
  },
  async downloadViaProxy(key) {
    const res = await fetch(`/api/backup/export/object?key=${encodeURIComponent(key)}`, { credentials: "same-origin", headers: localeHeaders() });
    if (res.status === 404) return null;
    if (!res.ok) throw new ApiError(res.status, "http_error", t("backup.fileDownloadFailedHttp", { status: res.status }));
    return new Uint8Array(await res.arrayBuffer());
  },
  async upload(url, data, headers) {
    const res = await fetch(url, { method: "PUT", body: data as BodyInit, headers, credentials: "omit" });
    if (!res.ok) throw new ApiError(res.status, "s3_error", t("backup.fileUploadFailedHttp", { status: res.status }));
  },
  async uploadViaProxy(importId, key, data, contentType) {
    const res = await fetch(`/api/backup/import/object?importId=${encodeURIComponent(importId)}&key=${encodeURIComponent(key)}`, {
      method: "PUT", body: data as BodyInit, headers: { "content-type": contentType, ...csrfHeaders() }, credentials: "same-origin",
    });
    if (!res.ok) {
      const j: any = await res.json().catch(() => null);
      throw new ApiError(res.status, j?.error ?? "http_error", j?.message ?? t("backup.fileUploadFailedHttp", { status: res.status }));
    }
  },
};

interface SaveHandle {
  createWritable(): Promise<{ write(d: Uint8Array): Promise<void>; close(): Promise<void>; abort(): Promise<void> }>;
}

/**
 * Streaming zip writer. With the File System Access API (Chromium) the archive streams straight to disk, so its size is
 * not limited by memory; elsewhere the chunks are collected into a Blob and downloaded at the end.
 */
export async function openZipWriter(fileName: string): Promise<ArchiveWriter & { finish(): Promise<void>; abort(): Promise<void> }> {
  const picker = (window as unknown as { showSaveFilePicker?: (o: unknown) => Promise<SaveHandle> }).showSaveFilePicker;
  let writable: Awaited<ReturnType<SaveHandle["createWritable"]>> | null = null;
  if (picker) {
    try {
      const handle = await picker({ suggestedName: fileName, types: [{ description: t("backup.edgemindBackup"), accept: { "application/zip": [".zip"] } }] });
      writable = await handle.createWritable();
    } catch (e) {
      if ((e as DOMException).name === "AbortError") throw new Error("已取消");
      writable = null;
    }
  }
  const parts: Uint8Array[] = [];
  let chain: Promise<void> = Promise.resolve();
  let failed: unknown = null;
  let done!: () => void;
  const ended = new Promise<void>((r) => (done = r));
  const zip = new Zip((err, chunk, final) => {
    if (err) failed = err;
    else if (writable) {
      const w = writable;
      chain = chain.then(() => w.write(chunk)).catch((e) => void (failed = e));
    } else parts.push(chunk);
    if (final) done();
  });
  return {
    async add(path, data, compress) {
      if (failed) throw failed;
      const f = compress ? new ZipDeflate(path, { level: 6 }) : new ZipPassThrough(path);
      zip.add(f);
      f.push(data, true);
      await chain; // back-pressure for the disk writer
    },
    async finish() {
      zip.end();
      await ended;
      await chain;
      if (failed) throw failed;
      if (writable) {
        await writable.close();
        return;
      }
      const url = URL.createObjectURL(new Blob(parts as BlobPart[], { type: "application/zip" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    },
    async abort() {
      zip.terminate();
      await writable?.abort().catch(() => {});
    },
  };
}

/** Zip reader over an uploaded file: lists entries once, decompresses one entry at a time. */
export async function openZipReader(file: File): Promise<ArchiveReader> {
  const buf = new Uint8Array(await file.arrayBuffer());
  const names: string[] = [];
  try {
    unzipSync(buf, { filter: (f) => (names.push(f.name), false) });
  } catch {
    throw new Error(t("backup.cantReadTheZipFile"));
  }
  return {
    list: () => names,
    read(path) {
      const out = unzipSync(buf, { filter: (f) => f.name === path })[path];
      if (!out) throw new Error(t("backup.theBackupFileIsMissing", { path }));
      return out;
    },
  };
}

export function backupFileName(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `edgemind-backup-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.zip`;
}
