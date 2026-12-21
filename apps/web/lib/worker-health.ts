import type { WorkerHealthInfo } from "@/lib/agent-worker";

const CLIENT_HEALTH_TIMEOUT_MS = 18000;

export async function fetchWorkerHealth(signal?: AbortSignal): Promise<WorkerHealthInfo> {
  const timeoutSignal = AbortSignal.timeout(CLIENT_HEALTH_TIMEOUT_MS);
  const combinedSignal = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;

  const res = await fetch("/api/worker/health", {
    method: "GET",
    cache: "no-store",
    signal: combinedSignal,
  });

  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;

  if (!res.ok || !data || data.status !== "ok") {
    const errMsg =
      data && typeof data.error === "string"
        ? data.error
        : `Health check failed with status ${res.status}`;
    throw new Error(errMsg);
  }

  const uptime =
    typeof data.uptime === "number"
      ? data.uptime
      : typeof data.uptimeSeconds === "number"
        ? data.uptimeSeconds
        : 0;

  return {
    status: "ok",
    uptime,
    uptimeSeconds: uptime,
    provider: typeof data.provider === "string" ? data.provider : undefined,
    model: typeof data.model === "string" ? data.model : undefined,
    schedulerRunning: Boolean(data.schedulerRunning),
  };
}
