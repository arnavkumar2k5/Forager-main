import { NextResponse, connection } from "next/server";
import { AgentWorkerError, checkWorkerHealth } from "@/lib/agent-worker";

export async function GET(): Promise<NextResponse> {
  await connection();

  try {
    const health = await checkWorkerHealth();
    return NextResponse.json(health, {
      status: 200,
      headers: {
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    const statusCode =
      error instanceof AgentWorkerError && error.status && error.status >= 500
        ? 502
        : 503;

    return NextResponse.json(
      {
        status: "offline",
        error: "Agent worker is currently unreachable.",
      },
      {
        status: statusCode,
        headers: {
          "Cache-Control": "no-store",
        },
      }
    );
  }
}
