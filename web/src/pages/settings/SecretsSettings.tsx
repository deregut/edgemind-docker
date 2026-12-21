import { useEffect, useState, type FormEvent } from "react";
import { AlertTriangle, KeyRound, Loader2, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { normalizeSecretName, parseAllowedDomains, type SecretDTO } from "@edgemind/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api";
import { t, translateText } from "@/i18n";

/** Settings → 密鑰: secrets vault for http_request `{{secret:NAME}}` (values are write-only). */
export function SecretsSection() {
  const [items, setItems] = useState<SecretDTO[] | null>(null);
  const [editing, setEditing] = useState<SecretDTO | null>(null);
  const [open, setOpen] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Reloads the list; a failure is shown in the card (not an endless spinner) with the server's message. */
  const load = () =>
    api<{ secrets: SecretDTO[] }>("/secrets")
      .then((r) => {
        setItems(r.secrets);
        setLoadError(null);
        return r.secrets;
      })
      .catch((e) => {
        setLoadError((e as Error).message);
        return null;
      });
  useEffect(() => {
    load();
  }, []);

  async function remove(s: SecretDTO) {
    if (!window.confirm(t("secrets.deleteSecretSkillsOrRequests", { name: s.name }))) return;
    try {
      await api(`/secrets/${s.id}`, { method: "DELETE" });
      toast.success(t("common.deleted"));
      load();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
        <div className="space-y-1.5">
          <CardTitle>{t("common.secrets")}</CardTitle>
          <CardDescription>
            {t("secrets.apiKeysAndOtherSecrets")} <code className="rounded bg-muted px-1">{t("secrets.secretName")}</code> {t("secrets.inARequestHasThe")}
          </CardDescription>
        </div>
        <Button size="sm" onClick={() => { setEditing(null); setOpen(true); }}><Plus /> {t("secrets.newSecret")}</Button>
      </CardHeader>
      <CardContent>
        {loadError ? (
          <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span className="min-w-0 flex-1">{t("secrets.couldntLoadTheSecrets", { loadError })}</span>
            <Button size="sm" variant="outline" onClick={() => load()}><RefreshCw /> {t("common.retry")}</Button>
          </div>
        ) : !items ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : !items.length ? (
          <p className="text-sm text-muted-foreground">{t("secrets.noSecretsYetForExample")} <code>E2B_API_KEY</code>{t("secrets.allowedDomain")} <code>api.e2b.app</code>{t("secrets.toLetTheE2bSandbox")}</p>
        ) : (
          <ul className="divide-y">
            {items.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-3 py-3">
                <KeyRound className="h-4 w-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-medium">{s.name}</span>
                    <span className="font-mono text-xs text-muted-foreground">{s.preview}</span>
                  </div>
                  {s.description && <div className="text-xs text-muted-foreground">{s.description}</div>}
                  <div className="mt-1 flex flex-wrap gap-1">
                    {s.allowedDomains.length ? s.allowedDomains.map((d) => <Badge key={d} variant="secondary" className="font-mono text-[11px]">{d}</Badge>) : <Badge variant="destructive">{t("secrets.noAllowedDomainsUnusable")}</Badge>}
                  </div>
                </div>
                <Button variant="ghost" size="icon" aria-label={t("common.edit")} onClick={() => { setEditing(s); setOpen(true); }}><Pencil /></Button>
                <Button variant="ghost" size="icon" aria-label={t("common.delete")} className="text-destructive" onClick={() => remove(s)}><Trash2 /></Button>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
      <SecretDialog open={open} onOpenChange={setOpen} editing={editing} onSaved={async (saved) => {
        setOpen(false);
        const list = await load();
        // Never let a save look successful when the list (what the model sees) does not contain it.
        if (list && !list.some((x) => x.id === saved.id && x.name === saved.name)) toast.error(t("secrets.sentButIsntInThe", { name: saved.name }));
        else if (list) toast.success(t("secrets.saved", { name: saved.name }));
      }} />
    </Card>
  );
}

function SecretDialog({ open, onOpenChange, editing, onSaved }: { open: boolean; onOpenChange(v: boolean): void; editing: SecretDTO | null; onSaved(saved: SecretDTO): void }) {
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [domains, setDomains] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setError(null);
    setName(editing?.name ?? "");
    setValue("");
    setDomains(editing?.allowedDomains.join("\n") ?? "");
    setDescription(editing?.description ?? "");
  }, [open, editing]);

  const parsed = parseAllowedDomains(domains);
  const nm = normalizeSecretName(name);
  const dirty = !!(value || (!editing && (name.trim() || domains.trim())));
  // Show what will be stored when normalization changed what was typed (https://, trailing slash, path, case…).
  const rewritten = domains.split(/[\s,，、；;]+/).filter(Boolean).some((d) => !parsed.domains.includes(d));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (parsed.errors.length) {
      setError(parsed.errors.map(translateText).join(t("common.semicolonSeparator")));
      return;
    }
    setBusy(true);
    const allowedDomains = parsed.domains;
    try {
      // The server normalizes the name the same way (NFKC, invisible characters, trim) and answers 400 with the reason.
      const r = editing
        ? await api<{ secret: SecretDTO }>(`/secrets/${editing.id}`, { method: "PATCH", body: { name, allowedDomains, description, ...(value ? { value } : {}) } })
        : await api<{ secret: SecretDTO }>("/secrets", { method: "POST", body: { name, value, allowedDomains, description } });
      if (!r?.secret?.id) throw new Error(t("secrets.theServerDidntReturnThe"));
      onSaved(r.secret);
    } catch (err) {
      const msg = (err as Error).message || t("secrets.saveFailed");
      setError(t("secrets.saveFailed2", { msg })); // shown inside the dialog, which stays open with what was typed
      toast.error(t("secrets.saveFailed2", { msg }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90dvh] max-w-lg overflow-y-auto"
        // A click outside / Esc must not silently throw away a typed value (it looked like 「已儲存」 but nothing was sent).
        onInteractOutside={(e) => { if (dirty) e.preventDefault(); }}
        onEscapeKeyDown={(e) => { if (dirty && !window.confirm(t("secrets.discardTheUnsavedSecret"))) e.preventDefault(); }}
      >
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{editing ? t("secrets.editSecret") : t("secrets.newSecret")}</DialogTitle>
            <DialogDescription>{t("secrets.theValueIsStoredEncrypted")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="secret-name">{t("common.name")}</Label>
            <Input id="secret-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="E2B_API_KEY" className="font-mono" required autoComplete="off" />
            <p className="text-xs text-muted-foreground">{t("secrets.lettersDigitsAndUnderscoresNot")} <code>{t("secrets.secretName")}</code> {t("secrets.inTheConversationCaseSensitive")}</p>
            {name && nm.error && <p className="text-xs text-destructive">{translateText(nm.error)}</p>}
            {name && !nm.error && nm.name !== name && <p className="text-xs text-muted-foreground">{t("secrets.willBeSavedAs")}<span className="font-mono">{nm.name}</span></p>}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="secret-value">{t("common.value")}</Label>
            <Input id="secret-value" type="password" value={value} onChange={(e) => setValue(e.target.value)} placeholder={editing ? t("secrets.leaveEmptyToKeepThe") : t("secrets.pasteTheApiKey")} required={!editing} autoComplete="new-password" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="secret-domains">{t("secrets.allowedDomains")}</Label>
            <textarea id="secret-domains" value={domains} onChange={(e) => setDomains(e.target.value)} rows={3} placeholder={"api.e2b.app\n*.example.com"}
              className="w-full resize-y rounded-md border bg-background px-3 py-2 font-mono text-sm" />
            <p className="text-xs text-muted-foreground">
              {t("secrets.oneHostNamePerLine")} <code>https://</code> {t("secrets.andThePath")}<code>*.example.com</code> {t("secrets.meansEverySubdomainNotExample")}
              <code>example.com</code> {t("secrets.matchesOnlyItselfWithoutSubdomains")}
            </p>
            {parsed.errors.map((err) => <p key={err} className="text-xs text-destructive">{translateText(err)}</p>)}
            {!parsed.errors.length && rewritten && parsed.domains.length > 0 && (
              <p className="text-xs text-muted-foreground">{t("secrets.willBeSavedAs")}<span className="font-mono">{parsed.domains.join(t("common.listSeparator"))}</span></p>
            )}
            {!parsed.errors.length && !parsed.domains.length && name.trim() && (
              <p className="text-xs text-amber-600 dark:text-amber-500">{t("secrets.noAllowedDomainsYetAfter")}</p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="secret-desc">{t("secrets.descriptionOptionalVisibleToThe")}</Label>
            <Input id="secret-desc" value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t("secrets.e2bCloudSandboxApiKey")} maxLength={500} />
          </div>
          {error && (
            <div role="alert" className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="min-w-0 break-words">{error}</span>
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>{t("common.cancel")}</Button>
            <Button type="submit" disabled={busy || parsed.errors.length > 0}>{busy && <Loader2 className="animate-spin" />} {t("common.save")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
