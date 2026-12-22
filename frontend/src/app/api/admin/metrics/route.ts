import { NextResponse } from "next/server";
import { getRateLimitHealth } from "@/lib/rateLimit";

export const dynamic = "force-dynamic";

export async function GET() {
  const rateLimit = getRateLimitHealth();

  return NextResponse.json(
    {
      status: rateLimit.degraded ? "degraded" : "ok",
      rateLimit,
      timestamp: new Date().toISOString(),
    },
    { status: rateLimit.degraded ? 503 : 200 },
  );
}
