import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { api } from "@/lib/api";
import { t } from "@/i18n";

interface StorageStatus { endpoint: string; bucket: string; region: string; corsOrigins: string[]; origin: string }

export function StorageSection() {
  const [s, setS] = useState<StorageStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api<StorageStatus>("/storage/status").then(setS).catch((e) => toast.error(e.message));
  useEffect(() => {
    load();
  }, []);
  if (!s) return null;
  const ok = s.corsOrigins.includes(location.origin);
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("storage.objectStorageS3")}</CardTitle>
        <CardDescription>{t("storage.connectionDetailsComeFromEnvironment")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <div className="grid grid-cols-[6rem_1fr] gap-y-1">
          <span className="text-muted-foreground">{t("storage.endpoint")}</span><span className="break-all">{s.endpoint}</span>
          <span className="text-muted-foreground">Bucket</span><span>{s.bucket}</span>
          <span className="text-muted-foreground">{t("storage.region")}</span><span>{s.region}</span>
          <span className="text-muted-foreground">{t("storage.corsOrigins")}</span><span>{s.corsOrigins.length ? s.corsOrigins.join(t("common.listSeparator")) : t("storage.notSet")}</span>
        </div>
        <div className="flex items-center gap-3">
          <Button size="sm" disabled={busy} onClick={async () => {
            setBusy(true);
            try {
              await api("/storage/cors", { method: "POST", body: { origin: location.origin } });
              toast.success(t("storage.bucketCorsConfigured"));
              load();
            } catch (e) {
              toast.error((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}>{ok ? t("storage.reapplyCors") : t("storage.allowDirectUploadsFrom", { origin: location.origin })}</Button>
          {!ok && <span className="text-xs text-amber-600">{t("storage.theCurrentUrlIsntIn")}</span>}
        </div>
      </CardContent>
    </Card>
  );
}
