import { useEffect, useState } from "react";
import { toast } from "sonner";
import { PERMISSION_MODES, PERMISSION_MODE_LABELS, type AgentSettingsDTO, type PermissionMode } from "@edgemind/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { api } from "@/lib/api";
import { modelLabel, useWorkspace } from "@/lib/workspace";
import { t, translateText } from "@/i18n";

const numOrNull = (s: string) => (s.trim() === "" || Number(s) <= 0 ? null : Number(s));

export function AgentSettingsSection() {
  const ws = useWorkspace();
  const [s, setS] = useState<AgentSettingsDTO | null>(null);
  const [mode, setMode] = useState<PermissionMode>("normal");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<AgentSettingsDTO>("/settings/agent").then(setS).catch((e) => toast.error(e.message));
    api<{ globalMode: PermissionMode }>("/permissions").then((r) => setMode(r.globalMode)).catch(() => {});
  }, []);
  if (!s) return null;

  const price = (id: string, k: "input" | "output" | "cachedInput") => s.modelPrices[id]?.[k] ?? "";
  const setPrice = (id: string, k: "input" | "output" | "cachedInput", v: string) => {
    const cur = s.modelPrices[id] ?? { input: 0, output: 0 };
    const next = { ...cur, [k]: k === "cachedInput" && v === "" ? undefined : Number(v) || 0 };
    setS({ ...s, modelPrices: { ...s.modelPrices, [id]: next } });
  };

  async function save() {
    setBusy(true);
    try {
      await api("/settings/agent", { method: "PUT", body: s });
      await api("/permissions/mode", { method: "PUT", body: { scope: "global", mode } });
      await ws.refreshMeta();
      toast.success(t("common.saved"));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader><CardTitle>{t("agentSettings.defaults")}</CardTitle><CardDescription>{t("agentSettings.projectsAndIndividualConversationsCan")}</CardDescription></CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>{t("common.defaultModel")}</Label>
            <NativeSelect value={s.defaultModelId ?? ""} onChange={(e) => setS({ ...s, defaultModelId: e.target.value || null })}>
              <option value="">{t("agentSettings.firstAvailableModel")}</option>
              {ws.models.map((m) => <option key={m.id} value={m.id}>{m.providerName} · {modelLabel(m)}</option>)}
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label>{t("agentSettings.modelForAutoTitling")}</Label>
            <NativeSelect value={s.titleModelId ?? ""} onChange={(e) => setS({ ...s, titleModelId: e.target.value || null })}>
              <option value="">{t("agentSettings.sameAsTheConversation")}</option>
              {ws.models.map((m) => <option key={m.id} value={m.id}>{m.providerName} · {modelLabel(m)}</option>)}
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label>{t("agentSettings.globalPermissionMode")}</Label>
            <NativeSelect value={mode} onChange={(e) => setMode(e.target.value as PermissionMode)}>
              {PERMISSION_MODES.map((m) => <option key={m} value={m}>{translateText(PERMISSION_MODE_LABELS[m])}</option>)}
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label>{t("agentSettings.maxStepsPerRun")}</Label>
            <Input type="number" min={1} max={200} value={s.maxSteps} onChange={(e) => setS({ ...s, maxSteps: Number(e.target.value) || 1 })} />
          </div>
        </CardContent>
      </Card>
      <Card className="border-red-500/40">
        <CardHeader>
          <CardTitle>{t("agentSettings.fullPermissionsModeLimits")}</CardTitle>
          <CardDescription>{t("agentSettings.inFullPermissionsModeTools")}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-3">
          <div className="space-y-1.5">
            <Label>{t("agentSettings.stepLimit")}</Label>
            <Input type="number" min={1} value={s.fullModeCaps.maxSteps ?? ""} onChange={(e) => setS({ ...s, fullModeCaps: { ...s.fullModeCaps, maxSteps: numOrNull(e.target.value) } })} />
          </div>
          <div className="space-y-1.5">
            <Label>{t("agentSettings.tokenLimitInputOutput")}</Label>
            <Input type="number" min={1} value={s.fullModeCaps.maxTokens ?? ""} onChange={(e) => setS({ ...s, fullModeCaps: { ...s.fullModeCaps, maxTokens: numOrNull(e.target.value) } })} />
          </div>
          <div className="space-y-1.5">
            <Label>{t("agentSettings.costLimitUsd")}</Label>
            <Input type="number" min={0} step="0.01" value={s.fullModeCaps.maxCostUsd ?? ""} onChange={(e) => setS({ ...s, fullModeCaps: { ...s.fullModeCaps, maxCostUsd: numOrNull(e.target.value) } })} />
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>{t("agentSettings.modelPrices")}</CardTitle><CardDescription>{t("agentSettings.usdPricePerMillionTokens")}</CardDescription></CardHeader>
        <CardContent className="space-y-2">
          {!ws.models.length && <p className="text-sm text-muted-foreground">{t("agentSettings.noModelsSetUpYet")}</p>}
          {ws.models.map((m) => (
            <div key={m.id} className="grid grid-cols-[1fr_6rem_6rem_6rem] items-center gap-2 text-sm">
              <span className="truncate">{m.providerName} · {modelLabel(m)}</span>
              <Input type="number" min={0} step="0.01" placeholder={t("common.input")} value={price(m.id, "input")} onChange={(e) => setPrice(m.id, "input", e.target.value)} />
              <Input type="number" min={0} step="0.01" placeholder={t("agentSettings.cachedInput")} value={price(m.id, "cachedInput")} onChange={(e) => setPrice(m.id, "cachedInput", e.target.value)} />
              <Input type="number" min={0} step="0.01" placeholder={t("common.output")} value={price(m.id, "output")} onChange={(e) => setPrice(m.id, "output", e.target.value)} />
            </div>
          ))}
        </CardContent>
      </Card>
      <div className="flex justify-end"><Button onClick={save} disabled={busy}>{t("common.save")}</Button></div>
    </div>
  );
}
