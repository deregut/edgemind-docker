import { useRef, useState } from "react";
import { AlertTriangle, Download, Loader2, Upload } from "lucide-react";
import { toast } from "sonner";
import {
  BACKUP_MIN_PASSPHRASE, BACKUP_REPLACE_CONFIRM, BACKUP_REPLACE_CONFIRM_BY_LOCALE, readBackupManifest, runBackupExport, runBackupImport,
  type ArchiveReader, type BackupCheckResponse, type BackupImportMode, type BackupManifest, type BackupProgress, type ImportResult,
} from "@edgemind/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import { backupFileName, browserTransport, openZipReader, openZipWriter } from "@/lib/backup";
import { getLocale, t, translateText } from "@/i18n";

const TABLE_LABELS: Record<string, string> = {
  settings: t("backupSettings.settings"),
  providers: t("common.providers"),
  models: t("backupSettings.models"),
  projects: t("common.projects"),
  conversations: t("common.conversations"),
  messages: t("backupSettings.messagesInclBranches"),
  files: t("common.files"),
  file_versions: t("backupSettings.fileVersions"),
  kb_collections: t("backupSettings.knowledgeBases"),
  kb_documents: t("backupSettings.knowledgeBaseDocuments"),
  kb_chunks: t("backupSettings.knowledgeBaseChunks"),
  memories: t("backupSettings.memories"),
  skills: "Skills",
  mcp_servers: t("common.mcpServers"),
  mcp_tools: t("backupSettings.mcpTools"),
  tool_policies: t("backupSettings.toolPermissions"),
  secrets: t("common.secrets"),
  scheduled_tasks: t("backupSettings.scheduledTasks"),
  scheduled_task_runs: t("backupSettings.scheduledTaskRuns"),
  usage_logs: t("backupSettings.usageLogs"),
};
const label = (t: string) => TABLE_LABELS[t] ?? t;

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function progressText(p: BackupProgress | null): string {
  if (!p) return "";
  const what = p.phase === "rows" ? t("backupSettings.data", { v: label(p.label) }) : p.phase === "objects" ? t("common.files") : p.phase === "markdown" ? t("backupSettings.markdownConversations") : translateText(p.label);
  return p.total ? t("common.withDetail", { text: what, detail: `${p.done}/${p.total}` }) : what;
}

function Toggle({ id, checked, onChange, disabled, children }: { id: string; checked: boolean; onChange(v: boolean): void; disabled?: boolean; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3">
      <Switch id={id} checked={checked} onCheckedChange={onChange} disabled={disabled} className="mt-0.5" />
      <Label htmlFor={id} className="font-normal leading-snug">{children}</Label>
    </div>
  );
}

export function BackupSection() {
  return (
    <div className="space-y-4">
      <ExportCard />
      <ImportCard />
    </div>
  );
}

function ExportCard() {
  const [files, setFiles] = useState(true);
  const [versions, setVersions] = useState(true);
  const [secrets, setSecrets] = useState(true);
  const [usage, setUsage] = useState(false);
  const [markdown, setMarkdown] = useState(true);
  const [pass, setPass] = useState("");
  const [pass2, setPass2] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<BackupProgress | null>(null);

  async function run() {
    if (secrets) {
      if (pass.length < BACKUP_MIN_PASSPHRASE) return toast.error(t("backupSettings.theBackupPasswordNeedsAt", { BACKUP_MIN_PASSPHRASE }));
      if (pass !== pass2) return toast.error(t("backupSettings.theBackupPasswordsDontMatch"));
    }
    setBusy(true);
    setProgress({ phase: "start", label: t("backupSettings.preparing"), done: 0, total: 0 });
    let writer: Awaited<ReturnType<typeof openZipWriter>> | null = null;
    try {
      writer = await openZipWriter(backupFileName());
      const { manifest } = await runBackupExport(
        browserTransport,
        { includeFiles: files, includeFileVersions: files && versions, includeSecrets: secrets, includeUsage: usage, includeMarkdown: markdown, passphrase: secrets ? pass : undefined, untitledName: t("backupSettings.untitledConversation") },
        writer,
        setProgress,
      );
      await writer.finish();
      const rows = manifest.tables.reduce((n, t) => n + t.rows, 0);
      toast.success(t("backupSettings.backupCompleteRowsFiles", { rows, count: manifest.objects.count, v: formatBytes(manifest.objects.bytes) }));
      for (const w of manifest.warnings) toast.warning(translateText(w));
      setPass("");
      setPass2("");
    } catch (e) {
      await writer?.abort();
      if ((e as Error).message !== "已取消") toast.error(t("backupSettings.backupFailed", { message: translateText((e as Error).message) }));
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("backupSettings.exportBackup")}</CardTitle>
        <CardDescription>
          {t("backupSettings.packsSettingsProvidersConversationsWith")}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <div className="space-y-3">
          <Toggle id="bk-files" checked={files} onChange={setFiles} disabled={busy}>{t("backupSettings.includeFilesProjectFilesChat")}</Toggle>
          <Toggle id="bk-versions" checked={files && versions} onChange={setVersions} disabled={busy || !files}>{t("backupSettings.includeOlderFileVersions")}</Toggle>
          <Toggle id="bk-md" checked={markdown} onChange={setMarkdown} disabled={busy}>{t("backupSettings.alsoSaveAllConversationsAs")}</Toggle>
          <Toggle id="bk-usage" checked={usage} onChange={setUsage} disabled={busy}>{t("backupSettings.includeUsageLogs")}</Toggle>
          <Toggle id="bk-secrets" checked={secrets} onChange={setSecrets} disabled={busy}>{t("backupSettings.includeApiKeysAndSecrets")}</Toggle>
        </div>
        {secrets && (
          <div className="grid max-w-md gap-3 rounded-md border p-3">
            <p className="text-xs text-muted-foreground">
              {t("backupSettings.keysAreDecryptedWithThe")}
            </p>
            <div className="space-y-1.5"><Label htmlFor="bk-pass">{t("backupSettings.backupPassword")}</Label><Input id="bk-pass" type="password" autoComplete="new-password" value={pass} onChange={(e) => setPass(e.target.value)} disabled={busy} /></div>
            <div className="space-y-1.5"><Label htmlFor="bk-pass2">{t("backupSettings.confirmBackupPassword")}</Label><Input id="bk-pass2" type="password" autoComplete="new-password" value={pass2} onChange={(e) => setPass2(e.target.value)} disabled={busy} /></div>
          </div>
        )}
        <p className="text-xs text-muted-foreground">{t("backupSettings.notIncludedTheLoginPassword")}</p>
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={run} disabled={busy}>{busy ? <Loader2 className="animate-spin" /> : <Download />} {t("backupSettings.downloadBackup")}</Button>
          {busy && <span className="text-xs text-muted-foreground">{progressText(progress)}</span>}
        </div>
      </CardContent>
    </Card>
  );
}

interface Loaded {
  name: string;
  reader: ArchiveReader;
  manifest: BackupManifest;
  check: BackupCheckResponse;
}

function ImportCard() {
  const input = useRef<HTMLInputElement>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [reading, setReading] = useState(false);
  const [mode, setMode] = useState<BackupImportMode>("merge");
  const [confirmText, setConfirmText] = useState("");
  const confirmPhrase = BACKUP_REPLACE_CONFIRM_BY_LOCALE[getLocale()] ?? BACKUP_REPLACE_CONFIRM;
  const [pass, setPass] = useState("");
  const [withSecrets, setWithSecrets] = useState(true);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<BackupProgress | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);

  async function pick(file: File | undefined) {
    if (!file) return;
    setReading(true);
    setLoaded(null);
    setResult(null);
    try {
      const reader = await openZipReader(file);
      const manifest = await readBackupManifest(reader);
      const check = await api<BackupCheckResponse>("/backup/import/check", { method: "POST", body: { manifest } });
      setLoaded({ name: file.name, reader, manifest, check });
      setWithSecrets(!!manifest.secrets);
    } catch (e) {
      toast.error(translateText((e as Error).message));
    } finally {
      setReading(false);
      if (input.current) input.current.value = "";
    }
  }

  async function run() {
    if (!loaded) return;
    if (mode === "replace" && confirmText !== confirmPhrase) return toast.error(t("backupSettings.typeToConfirm", { BACKUP_REPLACE_CONFIRM: confirmPhrase }));
    const secrets = !!loaded.manifest.secrets && withSecrets;
    if (secrets && !pass) return toast.error(t("backupSettings.enterTheBackupPasswordOr"));
    setBusy(true);
    setResult(null);
    try {
      const r = await runBackupImport(browserTransport, loaded.reader, { mode, confirm: mode === "replace" ? confirmText : undefined, passphrase: secrets ? pass : undefined, importSecrets: secrets }, setProgress);
      // Knowledge-base vectors are not in the backup: start re-indexing (needs the embedding provider's key).
      for (const id of r.reindex) await api(`/kb/collections/${id}/index/resume`, { method: "POST", body: {} }).catch(() => {});
      setResult(r);
      toast.success(t("backupSettings.restoreCompleteReloadThePage"));
    } catch (e) {
      toast.error(t("backupSettings.restoreFailedTheCompletedPart", { message: translateText((e as Error).message) }));
    } finally {
      setBusy(false);
      setProgress(null);
      setPass("");
    }
  }

  const m = loaded?.manifest;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("backupSettings.restoreBackup")}</CardTitle>
        <CardDescription>{t("backupSettings.chooseAnEdgemindBackupFile")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <input ref={input} type="file" accept=".zip,application/zip" className="hidden" onChange={(e) => pick(e.target.files?.[0])} />
        <Button variant="outline" onClick={() => input.current?.click()} disabled={reading || busy}>
          {reading ? <Loader2 className="animate-spin" /> : <Upload />} {t("backupSettings.chooseBackupFile")}
        </Button>

        {loaded && m && (
          <div className="space-y-4">
            <div className="grid grid-cols-[7rem_1fr] gap-y-1">
              <span className="text-muted-foreground">{t("common.files")}</span><span className="break-all">{loaded.name}</span>
              <span className="text-muted-foreground">{t("backupSettings.created")}</span><span>{new Date(m.createdAt).toLocaleString(getLocale())}</span>
              <span className="text-muted-foreground">{t("backupSettings.version")}</span><span>{t("backupSettings.edgemindDatabase", { appVersion: m.appVersion, lastMigration: m.schema.lastMigration })}</span>
              <span className="text-muted-foreground">{t("common.files")}</span><span>{m.options.includeFiles ? t("backupSettings.countV", { count: m.objects.count, v: formatBytes(m.objects.bytes) }) : t("backupSettings.notIncluded")}</span>
              <span className="text-muted-foreground">{t("backupSettings.keys")}</span><span>{m.secrets ? t("backupSettings.includedEncrypted") : t("backupSettings.notIncluded")}</span>
            </div>

            <div className="overflow-x-auto rounded-md border">
              <table className="w-full text-left text-xs">
                <thead className="bg-muted/50 text-muted-foreground">
                  <tr><th className="px-3 py-1.5 font-medium">{t("backupSettings.item")}</th><th className="px-3 py-1.5 text-right font-medium">{t("backupSettings.inBackup")}</th><th className="px-3 py-1.5 text-right font-medium">{t("backupSettings.current")}</th></tr>
                </thead>
                <tbody>
                  {m.tables.map((t) => (
                    <tr key={t.name} className="border-t">
                      <td className="px-3 py-1">{label(t.name)}</td>
                      <td className="px-3 py-1 text-right tabular-nums">{t.rows}</td>
                      <td className="px-3 py-1 text-right tabular-nums">{loaded.check.current[t.name] ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {loaded.check.issues.map((x) => <p key={x} className="flex items-start gap-2 text-destructive"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />{x}</p>)}
            {[...m.warnings, ...loaded.check.warnings].map((x) => <p key={x} className="text-xs text-amber-600">{translateText(x)}</p>)}

            {loaded.check.ok && (
              <>
                <fieldset className="space-y-2">
                  <legend className="mb-1 font-medium">{t("backupSettings.restoreMode")}</legend>
                  <label className="flex items-start gap-2">
                    <input type="radio" name="bk-mode" className="mt-1" checked={mode === "merge"} onChange={() => setMode("merge")} disabled={busy} />
                    <span><span className="font-medium">{t("backupSettings.merge")}</span>{t("backupSettings.keepTheCurrentDataAnd")}</span>
                  </label>
                  <label className="flex items-start gap-2">
                    <input type="radio" name="bk-mode" className="mt-1" checked={mode === "replace"} onChange={() => setMode("replace")} disabled={busy} />
                    <span><span className="font-medium">{t("backupSettings.replace")}</span>{t("backupSettings.firstEraseAllCurrentData")}</span>
                  </label>
                </fieldset>
                {mode === "replace" && (
                  <div className="max-w-sm space-y-1.5 rounded-md border border-destructive/40 p-3">
                    <Label htmlFor="bk-confirm">{t("backupSettings.thisCantBeUndoneType", { BACKUP_REPLACE_CONFIRM: confirmPhrase })}</Label>
                    <Input id="bk-confirm" value={confirmText} onChange={(e) => setConfirmText(e.target.value)} disabled={busy} />
                  </div>
                )}
                {m.secrets && (
                  <div className="max-w-sm space-y-3">
                    <Toggle id="bk-restore-secrets" checked={withSecrets} onChange={setWithSecrets} disabled={busy}>{t("backupSettings.restoreApiKeysAndSecrets")}</Toggle>
                    {withSecrets && (
                      <div className="space-y-1.5"><Label htmlFor="bk-ipass">{t("backupSettings.backupPassword")}</Label><Input id="bk-ipass" type="password" autoComplete="off" value={pass} onChange={(e) => setPass(e.target.value)} disabled={busy} /></div>
                    )}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-3">
                  <Button variant={mode === "replace" ? "destructive" : "default"} onClick={run} disabled={busy || (mode === "replace" && confirmText !== confirmPhrase)}>
                    {busy && <Loader2 className="animate-spin" />} {t("backupSettings.startRestore")}
                  </Button>
                  {busy && <span className="text-xs text-muted-foreground">{progressText(progress)}</span>}
                </div>
              </>
            )}
          </div>
        )}

        {result && (
          <div className="space-y-1 rounded-md border p-3 text-xs">
            <p className="font-medium">{t("backupSettings.restoreResult")}</p>
            {Object.keys(result.inserted).map((table) => (
              <p key={table}>{t("backupSettings.added", { v: label(table), v2: result.inserted[table] })}{result.skipped[table] ? t("backupSettings.skipped", { v: result.skipped[table] }) : ""}</p>
            ))}
            <p>{t("backupSettings.filesUploaded", { uploaded: result.objects.uploaded })}{result.objects.skipped ? t("backupSettings.skipped2", { skipped: result.objects.skipped }) : ""}{result.objects.failed.length ? t("backupSettings.failed", { failedCount: result.objects.failed.length }) : ""}</p>
            {result.reindex.length > 0 && <p>{t("backupSettings.knowledgeBaseVectorsAreBeing", { reindexCount: result.reindex.length })}</p>}
            {[...new Set(result.warnings)].map((w) => <p key={w} className="text-amber-600">{translateText(w)}</p>)}
            <Button size="sm" variant="outline" className="mt-2" onClick={() => location.reload()}>{t("backupSettings.reloadPage")}</Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
