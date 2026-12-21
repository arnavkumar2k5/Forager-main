import type { ScoutRunRequest, ScoutRunResponse } from "@repo/types";

const HEALTH_TIMEOUT_MS = 15000;
const RUN_TIMEOUT_MS = 55000;
const SCHEDULER_TIMEOUT_MS = 10000;

function getAgentWorkerUrl(): string {
  const raw = process.env.AGENT_WORKER_URL?.trim();
  const base = raw && raw.length > 0 ? raw : "http://localhost:4000";
  return base.replace(/\/+$/, "");
}

function isTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

export class AgentWorkerError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = "AgentWorkerError";
  }
}

export interface WorkerHealthInfo {
  status: string;
  uptime: number;
  uptimeSeconds?: number;
  provider?: string;
  model?: string;
  schedulerRunning?: boolean;
}

export async function checkWorkerHealth(): Promise<WorkerHealthInfo> {
  const workerUrl = getAgentWorkerUrl();

  try {
    const res = await fetch(`${workerUrl}/health`, {
      method: "GET",
      cache: "no-store",
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });

    if (!res.ok) {
      throw new AgentWorkerError(`Health check failed with status ${res.status}`, res.status);
    }

    const data = (await res.json()) as Record<string, unknown>;
    if (data.status !== "ok") {
      throw new AgentWorkerError("Agent worker reported unhealthy status", 503, data);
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
  } catch (error) {
    if (error instanceof AgentWorkerError) throw error;
    if (isTimeoutError(error)) {
      throw new AgentWorkerError("Agent worker health check timed out", 504, error);
    }
    throw new AgentWorkerError(
      `Failed to connect to agent-worker: ${(error as Error).message}`,
      undefined,
      error
    );
  }
}

export async function runScoutTask(
  request: ScoutRunRequest
): Promise<ScoutRunResponse> {
  const workerUrl = getAgentWorkerUrl();

  try {
    const res = await fetch(`${workerUrl}/api/v1/scout/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(request),
      cache: "no-store",
      signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
    });

    if (!res.ok) {
      const errBody = await res.text();
      let parsedMessage = errBody;
      try {
        const jsonErr = JSON.parse(errBody) as Record<string, unknown>;
        if (typeof jsonErr.error === "string") {
          parsedMessage = jsonErr.error;
        } else if (typeof jsonErr.message === "string") {
          parsedMessage = jsonErr.message;
        }
      } catch {
        // Fallback to raw response text
      }
      throw new AgentWorkerError(
        `Agent worker returned status ${res.status}: ${parsedMessage}`,
        res.status,
        errBody
      );
    }

    return (await res.json()) as ScoutRunResponse;
  } catch (error) {
    if (error instanceof AgentWorkerError) throw error;
    if (isTimeoutError(error)) {
      throw new AgentWorkerError("Agent worker request timed out", 504, error);
    }
    throw new AgentWorkerError(
      `Failed to dispatch scout run: ${(error as Error).message}`,
      undefined,
      error
    );
  }
}

export async function registerScoutWithScheduler(params: {
  id: string;
  goal: string;
  frequency?: string;
  isActive?: boolean;
}): Promise<void> {
  const workerUrl = getAgentWorkerUrl();

  try {
    const res = await fetch(`${workerUrl}/api/v1/scheduler/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
      cache: "no-store",
      signal: AbortSignal.timeout(SCHEDULER_TIMEOUT_MS),
    });

    if (!res.ok) {
      console.warn(
        `Notice: scheduler registration returned status ${res.status} for scout ${params.id}`
      );
    }
  } catch (err) {
    console.warn(
      "Notice: could not register scout with agent worker scheduler:",
      (err as Error).message
    );
  }
}

