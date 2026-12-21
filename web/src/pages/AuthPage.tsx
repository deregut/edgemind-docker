import { useState, type FormEvent } from "react";
import { Loader2, LockKeyhole } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ThemeToggle } from "@/components/ThemeToggle";
import { api } from "@/lib/api";
import { t } from "@/i18n";

const MIN = 10;

export function AuthPage({ mode, onDone }: { mode: "setup" | "login"; onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const setup = mode === "setup";

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (setup) {
      if (password.length < MIN) return setError(t("auth.thePasswordNeedsAtLeast", { MIN }));
      if (password !== confirm) return setError(t("auth.thePasswordsDontMatch"));
    }
    setBusy(true);
    try {
      await api(setup ? "/auth/setup" : "/auth/login", { method: "POST", body: { password } });
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-gradient-to-br from-indigo-500/10 via-background to-violet-500/10 p-4">
      <ThemeToggle className="absolute right-4 top-4" side="bottom" />
      <Card className="w-full max-w-sm">
        <CardHeader className="items-center text-center">
          <div className="mb-2 flex h-12 w-12 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-500 to-violet-500 text-white">
            <LockKeyhole className="h-6 w-6" />
          </div>
          <CardTitle className="text-xl">{setup ? t("auth.welcomeToEdgemind") : t("auth.signInToEdgemind")}</CardTitle>
          <CardDescription>{setup ? t("auth.firstLaunchSetTheAdmin") : t("auth.enterTheAdminPassword")}</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="pw">{t("auth.password")}</Label>
              <Input id="pw" type="password" autoComplete={setup ? "new-password" : "current-password"} autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
            {setup && (
              <div className="space-y-2">
                <Label htmlFor="pw2">{t("auth.confirmPassword")}</Label>
                <Input id="pw2" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
                <p className="text-xs text-muted-foreground">{t("auth.atLeastCharacters", { MIN })}</p>
              </div>
            )}
            {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
            <Button type="submit" className="w-full" disabled={busy || !password}>
              {busy && <Loader2 className="animate-spin" />}
              {setup ? t("auth.setPasswordAndStart") : t("auth.signIn")}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
