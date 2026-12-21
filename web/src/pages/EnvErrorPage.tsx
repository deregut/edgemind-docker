import type { StatusResponse } from "@edgemind/shared";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { t, translateText } from "@/i18n";

export function EnvErrorPage({ status, onRetry }: { status: StatusResponse; onRetry: () => void }) {
  const envBad = !status.env.ok;
  return (
    <div className="flex min-h-screen items-center justify-center p-4">
      <Card className="w-full max-w-2xl">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-destructive">
            <AlertTriangle className="h-5 w-5" /> {envBad ? t("envError.environmentVariablesAreIncomplete") : t("envError.cantConnectToTheDatabase")}
          </CardTitle>
          <CardDescription>
            {envBad
              ? t("envError.edgemindReadsTheDatabaseObject")
              : t("envError.environmentVariablesAreSetBut")}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {envBad ? (
            <ul className="divide-y rounded-lg border">
              {status.env.issues.map((i) => (
                <li key={i.key} className="p-3">
                  <div className="flex items-center gap-2 font-mono text-sm font-semibold">
                    {i.key}
                    <span className="rounded bg-destructive/10 px-1.5 py-0.5 font-sans text-xs text-destructive">
                      {i.problem === "missing" ? t("envError.missing") : t("envError.invalidFormat")}
                    </span>
                  </div>
                  <p className="mt-1 text-sm text-muted-foreground">{translateText(i.hint)}</p>
                </li>
              ))}
            </ul>
          ) : (
            <pre className="overflow-x-auto rounded-lg bg-muted p-3 text-xs">{status.db.error}</pre>
          )}
          <Button onClick={onRetry} variant="outline">
            <RefreshCw /> {t("envError.checkAgain")}
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
