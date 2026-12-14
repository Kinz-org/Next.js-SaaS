import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { rollupCurrentPeriod } from "@/lib/billing/metering";
import { safeCompare } from "@/lib/crypto";
import { pruneRateLimitWindows } from "@/lib/rate-limit";

/**
 * Cron job - rolls up token usage into UsageRecord for every org, then
 * deletes elapsed rate-limit windows (nothing else prunes them).
 *
 * Runs nightly via Vercel Cron / Cloudflare Cron / GitHub Actions:
 *
 *   # vercel.json
 *   "crons": [{ "path": "/api/cron/usage-meter", "schedule": "0 0 * * *" }]
 *
 * Protected by CRON_SECRET - set in .env.local.
 */
export async function GET(req: NextRequest) {
  // Verify the cron secret using constant-time comparison (prevents timing attacks)
  const authHeader = req.headers.get("authorization");
  const secret = process.env.CRON_SECRET;
  if (!secret || !authHeader || !safeCompare(authHeader, `Bearer ${secret}`)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    // Get all orgs that have an active subscription
    const orgs = await prisma.organization.findMany({
      where: {
        subscriptions: { some: { status: { in: ["ACTIVE", "TRIALING"] } } },
      },
      select: { id: true },
    });

    const results = await Promise.allSettled(orgs.map((org) => rollupCurrentPeriod(org.id)));

    const succeeded = results.filter((r) => r.status === "fulfilled").length;
    const failed = results.filter((r) => r.status === "rejected").length;

    // Housekeeping, kept apart from the rollup: a failed prune is logged and
    // reported but must not turn a successful rollup into a 500.
    let rateLimitWindowsPruned: number | null = null;
    try {
      rateLimitWindowsPruned = await pruneRateLimitWindows();
    } catch (err) {
      console.error("[CRON USAGE-METER] rate_limit_windows prune failed", err);
    }

    return NextResponse.json({
      ok: true,
      processed: orgs.length,
      succeeded,
      failed,
      rateLimitWindowsPruned,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    console.error("[CRON USAGE-METER ERROR]", err);
    return NextResponse.json({ error: "Cron failed" }, { status: 500 });
  }
}
