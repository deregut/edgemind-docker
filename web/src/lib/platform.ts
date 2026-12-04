import { useEffect, useState } from "react";
import type { PlatformFeatures, StatusResponse } from "@edgemind/shared";
import { api } from "@/lib/api";

const NONE: PlatformFeatures = { localExec: false, stdioMcp: false };
let cached: Promise<{ platform: string; features: PlatformFeatures }> | null = null;

/** Deployment platform + its capabilities (from /api/status; fetched once per page load). */
export function loadPlatform() {
  cached ??= api<StatusResponse>("/status")
    .then((s) => ({ platform: s.platform ?? "unknown", features: { ...NONE, ...(s.features ?? {}) } }))
    .catch(() => {
      cached = null;
      return { platform: "unknown", features: NONE };
    });
  return cached;
}

export function usePlatformFeatures(): PlatformFeatures {
  const [f, setF] = useState<PlatformFeatures>(NONE);
  useEffect(() => {
    let alive = true;
    loadPlatform().then((p) => alive && setF(p.features));
    return () => {
      alive = false;
    };
  }, []);
  return f;
}
