import { useCallback, useEffect, useRef, useState } from "react";
import { Download, FilePlus2, GitBranch, KeyRound, Loader2, Pencil, Plus, Sparkles, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import { SKILL_TEMPLATE, type ProjectDTO, type SkillDTO, type SkillDetailDTO, type SkillImportResult } from "@edgemind/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { ConfirmDialog, PromptDialog } from "@/components/PromptDialog";
import { api, apiUpload } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";
import { localeHeaders, t, translateText } from "@/i18n";

/** "Imported, with automatic fixes: …" notes come back in skipped[] too (server text: zh-TW 已匯入… or English Imported, …). */
const isFixNote = (reason: string) => reason.startsWith("已匯入") || reason.startsWith("Imported,");

const SOURCE: Record<string, string> = { upload: t("skills.zipUpload"), editor: t("skills.editor"), github: "GitHub", model: t("skills.createdByModel") };
const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`);
const TEXT_RE = /\.(md|markdown|txt|py|js|ts|mjs|cjs|sh|json|ya?ml|toml|csv|html?|css|xml|sql|rb|go|rs|java|r|lua|ini|cfg)$/i;

function reportImport(r: SkillImportResult) {
  if (r.imported.length) toast.success(t("skills.importedSkills", { importedCount: r.imported.length, v: r.imported.map((s) => s.name).join(t("common.listSeparator")) }));
  for (const s of r.skipped) (isFixNote(s.reason) ? toast.message : toast.error)(t("common.labelValue", { label: s.name, value: translateText(s.reason) }));
  if (!r.imported.length && !r.skipped.length) toast.error(t("skills.noSkillsWereImported"));
}

/** Settings → Skills: list, enable, create in the editor, zip upload, GitHub import, export, delete. */
export function SkillsSection() {
  const [skills, setSkills] = useState<SkillDTO[] | null>(null);
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [deleting, setDeleting] = useState<SkillDTO | null>(null);
  const [github, setGithub] = useState(false);
  const [tokenOpen, setTokenOpen] = useState(false);
  const [overwrite, setOverwrite] = useState(false);
  const [uploading, setUploading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => setSkills(await api<SkillDTO[]>("/skills")), []);
  useEffect(() => {
    load().catch((e) => toast.error((e as Error).message));
  }, [load]);

  async function upload(f: File) {
    if (f.size > 6 * 1024 * 1024) return toast.error(t("skills.zipLimitIs6Mb"));
    setUploading(true);
    try {
      reportImport(await apiUpload<SkillImportResult>(`/skills/upload${overwrite ? "?overwrite=1" : ""}`, f, "application/zip"));
      await load();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setUploading(false);
    }
  }

  async function toggle(s: SkillDTO, enabled: boolean) {
    try {
      const r = await api<SkillDTO>(`/skills/${s.id}`, { method: "PATCH", body: { enabled } });
      setSkills((xs) => xs?.map((x) => (x.id === r.id ? r : x)) ?? null);
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Sparkles className="size-4" /> Skills</CardTitle>
        <CardDescription>
          {t("skills.compatibleWithTheAgentSkills")}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={() => setEditing("new")}><Plus /> {t("skills.newSkill")}</Button>
          <Button size="sm" variant="outline" disabled={uploading} onClick={() => fileRef.current?.click()}>
            {uploading ? <Loader2 className="animate-spin" /> : <Upload />} {t("skills.uploadZip")}
          </Button>
          <Button size="sm" variant="outline" onClick={() => setGithub(true)}><GitBranch /> {t("skills.importFromGithub")}</Button>
          <Button size="sm" variant="ghost" onClick={() => setTokenOpen(true)}><KeyRound /> GitHub Token</Button>
          <label className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
            <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} /> {t("skills.overwriteOnNameClash")}
          </label>
          <input ref={fileRef} type="file" accept=".zip,application/zip" className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) upload(f);
            }} />
        </div>

        {!skills ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /> {t("common.loading")}</div>
        ) : !skills.length ? (
          <p className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">{t("skills.noSkillsYetCreateOne")}</p>
        ) : (
          <div className="divide-y rounded-md border">
            {skills.map((s) => (
              <div key={s.id} className="flex items-start gap-3 p-3">
                <Switch checked={s.enabled} onCheckedChange={(v) => toggle(s, v)} aria-label={t("common.enabled")} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-medium">{s.name}</span>
                    <Badge variant="outline">{SOURCE[s.source] ?? s.source}</Badge>
                    <span className="text-xs text-muted-foreground">{t("skills.files", { filesCount: s.files.length })}</span>
                  </div>
                  <p className="line-clamp-2 text-xs text-muted-foreground">{s.description}</p>
                  {s.sourceUrl && <a href={s.sourceUrl} target="_blank" rel="noreferrer" className="text-xs text-primary underline-offset-2 hover:underline">{s.sourceUrl}</a>}
                </div>
                <div className="flex shrink-0 gap-1">
                  <Button size="icon" variant="ghost" title={t("common.edit")} onClick={() => setEditing(s.id)}><Pencil /></Button>
                  <Button size="icon" variant="ghost" title={t("skills.exportZip")} asChild><a href={`/api/skills/${s.id}/export`} download><Download /></a></Button>
                  <Button size="icon" variant="ghost" title={t("common.delete")} onClick={() => setDeleting(s)}><Trash2 /></Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>

      {editing && <SkillEditor id={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={() => load()} onCreated={(id) => setEditing(id)} />}
      <GithubImportDialog open={github} onOpenChange={setGithub} overwrite={overwrite} onDone={load} />
      <GithubTokenDialog open={tokenOpen} onOpenChange={setTokenOpen} />
      <ConfirmDialog open={!!deleting} onOpenChange={(v) => !v && setDeleting(null)} title={t("skills.deleteSkill", { v: deleting?.name })}
        description={t("skills.allOfItsFilesIn")} destructive confirmLabel={t("common.delete")}
        onConfirm={async () => {
          await api(`/skills/${deleting!.id}`, { method: "DELETE" });
          setDeleting(null);
          await load();
        }} />
    </Card>
  );
}

function GithubImportDialog({ open, onOpenChange, overwrite, onDone }: { open: boolean; onOpenChange(v: boolean): void; overwrite: boolean; onDone(): void }) {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  async function run() {
    setBusy(true);
    try {
      reportImport(await api<SkillImportResult>("/skills/import", { method: "POST", body: { url: url.trim(), overwrite } }));
      onDone();
      onOpenChange(false);
      setUrl("");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("skills.importSkillsFromGithub")}</DialogTitle>
          <DialogDescription>
            {t("skills.pasteTheUrlOfA")}
          </DialogDescription>
        </DialogHeader>
        <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://github.com/anthropics/skills/tree/main/skills/pdf" onKeyDown={(e) => e.key === "Enter" && url.trim() && run()} />
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>{t("common.cancel")}</Button>
          <Button disabled={busy || !url.trim()} onClick={run}>{busy && <Loader2 className="animate-spin" />} {t("skills.import")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function GithubTokenDialog({ open, onOpenChange }: { open: boolean; onOpenChange(v: boolean): void }) {
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [token, setToken] = useState("");
  useEffect(() => {
    if (open) api<{ configured: boolean }>("/settings/github").then((r) => setConfigured(r.configured)).catch(() => {});
  }, [open]);
  async function save(v: string | null) {
    try {
      const r = await api<{ configured: boolean }>("/settings/github", { method: "PUT", body: { token: v } });
      setConfigured(r.configured);
      setToken("");
      toast.success(v ? t("skills.githubTokenSaved") : t("skills.githubTokenRemoved"));
      onOpenChange(false);
    } catch (e) {
      toast.error((e as Error).message);
    }
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("skills.githubTokenOptional")}</DialogTitle>
          <DialogDescription>
            {t("skills.usedForPrivateReposOr")}{configured === null ? "…" : configured ? t("skills.set") : t("skills.notSet")}
          </DialogDescription>
        </DialogHeader>
        <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="github_pat_…" autoComplete="off" />
        <DialogFooter>
          {configured && <Button variant="outline" className="text-destructive" onClick={() => save(null)}>{t("skills.remove")}</Button>}
          <Button disabled={!token.trim()} onClick={() => save(token.trim())}>{t("common.save")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Online editor: SKILL.md + any text file of the skill folder. */
function SkillEditor({ id, onClose, onSaved, onCreated }: { id: string | null; onClose(): void; onSaved(): void; onCreated(id: string): void }) {
  const [skill, setSkill] = useState<SkillDetailDTO | null>(null);
  const [path, setPath] = useState("SKILL.md");
  const [text, setText] = useState(id ? "" : SKILL_TEMPLATE);
  const [original, setOriginal] = useState(id ? "" : SKILL_TEMPLATE);
  const [loadingFile, setLoadingFile] = useState(false);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const dirty = text !== original;

  useEffect(() => {
    if (!id) return;
    api<SkillDetailDTO>(`/skills/${id}`)
      .then((s) => {
        setSkill(s);
        setPath("SKILL.md");
        setText(s.skillMd);
        setOriginal(s.skillMd);
      })
      .catch((e) => toast.error((e as Error).message));
  }, [id]);

  async function open(p: string) {
    if (!skill || p === path) return;
    if (dirty && !window.confirm(t("skills.theCurrentFileIsntSaved"))) return;
    if (!TEXT_RE.test(p) && p !== "SKILL.md") {
      toast.message(t("skills.thisIsntATextFile"));
      return;
    }
    setLoadingFile(true);
    try {
      const res = await fetch(`/api/skills/${skill.id}/file?path=${encodeURIComponent(p)}`, { credentials: "same-origin", headers: localeHeaders() });
      if (!res.ok) throw new Error(t("skills.readFailedHttp", { status: res.status }));
      const body = await res.text();
      setPath(p);
      setText(body);
      setOriginal(body);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setLoadingFile(false);
    }
  }

  async function save() {
    setBusy(true);
    try {
      if (!skill) {
        const s = await api<SkillDetailDTO>("/skills", { method: "POST", body: { content: text } });
        toast.success(t("skills.createdSkill", { name: s.name }));
        onSaved();
        onCreated(s.id);
        return;
      }
      const s = await api<SkillDetailDTO>(`/skills/${skill.id}/file`, { method: "PUT", body: { path, content: text } });
      setSkill(s);
      setOriginal(text);
      toast.success(t("common.saved"));
      onSaved();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function removeFile(p: string) {
    if (!skill || !window.confirm(t("skills.delete", { p }))) return;
    try {
      const s = await api<SkillDetailDTO>(`/skills/${skill.id}/file?path=${encodeURIComponent(p)}`, { method: "DELETE" });
      setSkill(s);
      if (p === path) {
        setPath("SKILL.md");
        setText(s.skillMd);
        setOriginal(s.skillMd);
      }
      onSaved();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  return (
    <Dialog open onOpenChange={(v) => !v && (!dirty || window.confirm(t("skills.notSavedYetCloseAnyway"))) && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-5xl overflow-hidden">
        <DialogHeader>
          <DialogTitle>{skill ? <>{t("skills.editSkill")} <span className="font-mono">{skill.name}</span></> : t("skills.newSkill")}</DialogTitle>
          <DialogDescription>{t("skills.skillMdFrontMatterNeeds")}</DialogDescription>
        </DialogHeader>
        <div className="grid min-h-0 gap-3 md:grid-cols-[200px_1fr]">
          <div className="space-y-1 overflow-y-auto md:max-h-[60vh]">
            {(skill?.files ?? [{ path: "SKILL.md", size: text.length, mime: "text/markdown" }]).map((f) => (
              <div key={f.path} className={`group flex items-center gap-1 rounded px-2 py-1 text-xs ${f.path === path ? "bg-accent" : "hover:bg-accent/50"}`}>
                <button className="min-w-0 flex-1 truncate text-left font-mono" title={f.path} onClick={() => open(f.path)}>{f.path}</button>
                <span className="shrink-0 text-[10px] text-muted-foreground">{fmtSize(f.size)}</span>
                {skill && f.path !== "SKILL.md" && (
                  <button className="hidden text-destructive group-hover:block" title={t("common.delete")} onClick={() => removeFile(f.path)}><Trash2 className="size-3" /></button>
                )}
              </div>
            ))}
            {skill && <Button size="sm" variant="ghost" className="w-full justify-start" onClick={() => setAdding(true)}><FilePlus2 /> {t("skills.addFile")}</Button>}
          </div>
          <div className="min-w-0 space-y-1.5">
            <Label className="font-mono text-xs">{path}{dirty && " •"}</Label>
            {loadingFile ? (
              <div className="flex h-[55vh] items-center justify-center text-muted-foreground"><Loader2 className="animate-spin" /></div>
            ) : (
              <textarea value={text} onChange={(e) => setText(e.target.value)} spellCheck={false}
                className="h-[55vh] w-full resize-none rounded-md border bg-background px-3 py-2 font-mono text-[13px] leading-relaxed" />
            )}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t("common.close")}</Button>
          <Button disabled={busy || (!dirty && !!skill)} onClick={save}>{busy && <Loader2 className="animate-spin" />} {skill ? t("common.save") : t("common.create")}</Button>
        </DialogFooter>
        <PromptDialog open={adding} onOpenChange={setAdding} title={t("skills.addFile")} placeholder="references/guide.md" description={t("skills.pathRelativeToTheSkill")} confirmLabel={t("common.create")}
          onSubmit={async (p) => {
            if (!skill) return;
            try {
              const s = await api<SkillDetailDTO>(`/skills/${skill.id}/file`, { method: "PUT", body: { path: p, content: "" } });
              setSkill(s);
              setPath(p.replace(/^\/+/, ""));
              setText("");
              setOriginal("");
              onSaved();
            } catch (e) {
              toast.error((e as Error).message);
            }
          }} />
      </DialogContent>
    </Dialog>
  );
}

/** Project → Skills: which skills this project's conversations may see (null = every enabled skill). */
export function ProjectSkills({ p, onSaved }: { p: ProjectDTO; onSaved(p: ProjectDTO): void }) {
  const ws = useWorkspace();
  const [skills, setSkills] = useState<SkillDTO[] | null>(null);
  useEffect(() => {
    api<SkillDTO[]>("/skills").then(setSkills).catch((e) => toast.error((e as Error).message));
  }, []);
  const all = p.enabledSkills === null;
  const enabled = new Set(p.enabledSkills ?? skills?.map((s) => s.id) ?? []);

  async function save(enabledSkills: string[] | null) {
    try {
      onSaved(await api<ProjectDTO>(`/projects/${p.id}`, { method: "PATCH", body: { enabledSkills } }));
      await ws.refreshProjects();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("skills.enabledSkills")}</CardTitle>
        <CardDescription>{t("skills.onlyTheCheckedSkillsAppear")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <label className="flex items-center gap-3 text-sm font-medium">
          <Switch checked={all} disabled={!skills} onCheckedChange={(v) => save(v ? null : (skills ?? []).map((s) => s.id))} />
          {t("skills.enableAllSkillsIncludingOnes")}
        </label>
        {!skills ? (
          <Loader2 className="size-4 animate-spin text-muted-foreground" />
        ) : !skills.length ? (
          <p className="text-sm text-muted-foreground">{t("skills.noSkillsYet")}</p>
        ) : (
          <div className="divide-y rounded-md border">
            {skills.map((s) => (
              <label key={s.id} className="flex items-start gap-3 p-3 text-sm">
                <input type="checkbox" className="mt-1" disabled={all} checked={all || enabled.has(s.id)}
                  onChange={(e) => {
                    const next = new Set(enabled);
                    if (e.target.checked) next.add(s.id);
                    else next.delete(s.id);
                    save([...next]);
                  }} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2"><span className="font-mono text-[13px]">{s.name}</span>{!s.enabled && <Badge variant="outline">{t("common.disabled")}</Badge>}</div>
                  <div className="line-clamp-2 text-xs text-muted-foreground">{s.description}</div>
                </div>
              </label>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
