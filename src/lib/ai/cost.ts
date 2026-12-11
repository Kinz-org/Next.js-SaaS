import { prisma } from "@/lib/prisma";
import { dispatchWebhookEvent } from "@/lib/webhooks/dispatcher";

/**
 * ⭐ AI COST OBSERVABILITY - THE 5TH USP
 *
 * Every LLM call is metered and attributed to org + user + conversation + model.
 * This module powers:
 *   - Live /usage dashboard (per-day, per-agent, per-user cost breakdowns)
 *   - Per-org budget caps (80% / 100% alerts)
 *   - Usage-based billing (overage priced per 1K tokens)
 *
 * No AI SaaS boilerplate ships this out of the box.
 * Founders get burned by token bills because they can't see them - we fix that.
 */

export type RecordTokenUsageInput = {
  organizationId: string;
  userId?: string;
  conversationId?: string;
  modelConfigId: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  costUsd: number;
  requestId?: string;
};

/**
 * Insert a TokenUsage row. Fire-and-forget from the caller's perspective -
 * should never throw or block the chat stream.
 */
export async function recordTokenUsage(input: RecordTokenUsageInput): Promise<void> {
  await prisma.tokenUsage.create({
    data: {
      organizationId: input.organizationId,
      userId: input.userId ?? null,
      conversationId: input.conversationId ?? null,
      modelConfigId: input.modelConfigId,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      cachedTokens: input.cachedTokens ?? 0,
      costUsd: input.costUsd,
      requestId: input.requestId ?? null,
    },
  });
}

/**
 * Check if the org is within its token budget. Throws if exceeded.
 *
 * Budget = Plan.tokenQuota (monthly). If -1, unlimited.
 * Comparison: SUM(TokenUsage.inputTokens + outputTokens) for current period
 * vs. Plan.tokenQuota.
 *
 * GRACEFUL DEGRADATION: If the org has no active subscription (e.g. a new
 * trial org that hasn't been set up in Stripe yet, or the demo org from
 * the seed script), fall back to the Free plan's quota instead of throwing.
 * This lets users try the chat before billing is configured. Once a
 * subscription exists (status ACTIVE or TRIALING), that plan's quota applies.
 */
export async function checkBudget(organizationId: string): Promise<void> {
  // Read the subscription once and use it for both the quota and the billing
  // period. Reading it twice (once here, once in getCurrentPeriodUsage) let
  // an org with two live subscriptions get its quota from one plan and its
  // period from the other (IMPROVEMENTS item 17).
  const subscription = await findLiveSubscription(organizationId);

  // Determine the applicable quota
  let quota: number;
  if (subscription) {
    quota = subscription.plan.tokenQuota;
  } else {
    // No subscription - fall back to the Free plan quota (50K tokens/month).
    // This lets new/trial users chat before billing is set up.
    const freePlan = await prisma.plan.findUnique({ where: { slug: "free" } });
    quota = freePlan?.tokenQuota ?? 50_000;
  }

  // Unlimited plan
  if (quota === -1) return;

  const usage = await usageForSubscription(organizationId, subscription);

  // 80% / 100% alerts, dispatched as a "usage.budget_threshold" webhook
  // event. Each threshold fires at most once per billing period (see
  // alertBudgetThreshold), and the 100% alert is sent *before* throwing so
  // the org hears about being cut off rather than only about approaching it.
  if (usage.totalTokens >= quota) {
    await alertBudgetThreshold(organizationId, usage.totalTokens, quota, 100, usage.periodStart).catch(
      () => null
    );
    throw new Error("BUDGET_EXCEEDED");
  }

  if (usage.totalTokens >= quota * 0.8) {
    await alertBudgetThreshold(organizationId, usage.totalTokens, quota, 80, usage.periodStart).catch(
      () => null
    );
  }
}

/**
 * Get the org's token usage for the current billing period.
 */
export async function getCurrentPeriodUsage(organizationId: string): Promise<{
  totalTokens: number;
  totalCostUsd: number;
  periodStart: Date;
  periodEnd: Date;
}> {
  return usageForSubscription(organizationId, await findLiveSubscription(organizationId));
}

/**
 * The org's live (ACTIVE or TRIALING) subscription, with its plan. When there
 * is more than one (an upgrade that left the old one TRIALING, say), the
 * newest wins, always: every caller must agree on which one that is.
 */
function findLiveSubscription(organizationId: string) {
  return prisma.subscription.findFirst({
    where: { organizationId, status: { in: ["ACTIVE", "TRIALING"] } },
    include: { plan: true },
    orderBy: { createdAt: "desc" },
  });
}

async function usageForSubscription(
  organizationId: string,
  subscription: { currentPeriodStart: Date | null; currentPeriodEnd: Date | null } | null
): Promise<{
  totalTokens: number;
  totalCostUsd: number;
  periodStart: Date;
  periodEnd: Date;
}> {
  const periodStart = subscription?.currentPeriodStart ?? startOfMonth(new Date());
  const periodEnd = subscription?.currentPeriodEnd ?? endOfMonth(new Date());

  const result = await prisma.tokenUsage.aggregate({
    where: {
      organizationId,
      createdAt: { gte: periodStart, lte: periodEnd },
    },
    _sum: {
      inputTokens: true,
      outputTokens: true,
      cachedTokens: true,
      costUsd: true,
    },
  });

  const totalTokens =
    (result._sum.inputTokens ?? 0) + (result._sum.outputTokens ?? 0);

  return {
    totalTokens,
    totalCostUsd: result._sum.costUsd ?? 0,
    periodStart,
    periodEnd,
  };
}

/**
 * Get usage breakdown by day for a date range.
 * Used by the /usage dashboard chart.
 */
export async function getDailyUsageBreakdown(
  organizationId: string,
  startDate: Date,
  endDate: Date
): Promise<
  Array<{ date: string; tokens: number; costUsd: number; inputTokens: number; outputTokens: number }>
> {
  const rows = await prisma.$queryRawUnsafe<
    Array<{
      date: string;
      tokens: bigint;
      costUsd: number;
      inputTokens: bigint;
      outputTokens: bigint;
    }>
  >(
    `SELECT
       DATE(created_at) AS date,
       SUM(input_tokens + output_tokens) AS tokens,
       SUM(cost_usd) AS "costUsd",
       SUM(input_tokens) AS "inputTokens",
       SUM(output_tokens) AS "outputTokens"
     FROM token_usage
     WHERE organization_id = $1::uuid
       AND created_at >= $2::timestamptz
       AND created_at <= $3::timestamptz
     GROUP BY DATE(created_at)
     ORDER BY date ASC`,
    organizationId,
    startDate,
    endDate
  );

  return rows.map((r) => ({
    date: r.date,
    tokens: Number(r.tokens),
    costUsd: Number(r.costUsd),
    inputTokens: Number(r.inputTokens),
    outputTokens: Number(r.outputTokens),
  }));
}

/**
 * Get usage breakdown by user for a date range.
 */
export async function getUserUsageBreakdown(
  organizationId: string,
  startDate: Date,
  endDate: Date
): Promise<
  Array<{
    userId: string;
    userName: string | null;
    userEmail: string;
    tokens: number;
    costUsd: number;
    conversationCount: number;
  }>
> {
  const rows = await prisma.$queryRawUnsafe<
    Array<{
      userId: string;
      userName: string | null;
      userEmail: string;
      tokens: bigint;
      costUsd: number;
      conversationCount: bigint;
    }>
  >(
    `SELECT
       tu.user_id AS "userId",
       u.name AS "userName",
       u.email AS "userEmail",
       SUM(tu.input_tokens + tu.output_tokens) AS tokens,
       SUM(tu.cost_usd) AS "costUsd",
       COUNT(DISTINCT tu.conversation_id) AS "conversationCount"
     FROM token_usage tu
     LEFT JOIN users u ON u.id = tu.user_id
     WHERE tu.organization_id = $1::uuid
       AND tu.created_at >= $2::timestamptz
       AND tu.created_at <= $3::timestamptz
     GROUP BY tu.user_id, u.name, u.email
     ORDER BY tokens DESC`,
    organizationId,
    startDate,
    endDate
  );

  return rows.map((r) => ({
    userId: r.userId,
    userName: r.userName,
    userEmail: r.userEmail,
    tokens: Number(r.tokens),
    costUsd: Number(r.costUsd),
    conversationCount: Number(r.conversationCount),
  }));
}

/**
 * Get usage breakdown by model for a date range.
 */
export async function getModelUsageBreakdown(
  organizationId: string,
  startDate: Date,
  endDate: Date
): Promise<
  Array<{
    modelConfigId: string;
    provider: string;
    modelName: string;
    tokens: number;
    costUsd: number;
    requestCount: number;
  }>
> {
  const rows = await prisma.tokenUsage.groupBy({
    where: {
      organizationId,
      createdAt: { gte: startDate, lte: endDate },
    },
    by: ["modelConfigId"],
    _sum: {
      inputTokens: true,
      outputTokens: true,
      costUsd: true,
    },
    _count: true,
  });

  const configs = await prisma.modelConfig.findMany({
    where: { id: { in: rows.map((r) => r.modelConfigId) } },
  });

  return rows.map((r) => {
    const config = configs.find((c) => c.id === r.modelConfigId);
    return {
      modelConfigId: r.modelConfigId,
      provider: config?.provider ?? "unknown",
      modelName: config?.modelName ?? "unknown",
      tokens: (r._sum.inputTokens ?? 0) + (r._sum.outputTokens ?? 0),
      costUsd: r._sum.costUsd ?? 0,
      requestCount: r._count,
    };
  });
}

// ─── Internal helpers ────────────────────────────────────────────────────────

/**
 * Dispatch a "usage.budget_threshold" webhook event to every endpoint the
 * org has subscribed to it (see lib/webhooks/dispatcher.ts). Orgs opt in the
 * same way they do for any other event - WebhookEndpoint.events is a plain
 * string array, there's no central registry to register this event type in.
 *
 * Once per threshold per billing period: checkBudget() runs on every chat
 * request, so without this guard every message past 80% sent another
 * webhook. The dispatcher already records each delivery as a WebhookEvent
 * row, so a row for this org, event type and `threshold` created since
 * `periodStart` means the alert was already sent. (If the org has no
 * subscribed endpoint, no row exists and no webhook goes out either, so
 * re-checking costs one query and sends nothing.)
 *
 * Never throws - checkBudget() already wraps this call in `.catch(() =>
 * null)`, but guard here too since a failed alert must never block the
 * chat stream that triggered it.
 */
async function alertBudgetThreshold(
  organizationId: string,
  currentTokens: number,
  quotaTokens: number,
  threshold: 80 | 100,
  periodStart: Date
): Promise<void> {
  try {
    const alreadySent = await prisma.webhookEvent.findFirst({
      where: {
        eventType: "usage.budget_threshold",
        createdAt: { gte: periodStart },
        endpoint: { organizationId },
        payload: { path: ["payload", "threshold"], equals: threshold },
      },
      select: { id: true },
    });
    if (alreadySent) return;

    const percent = Math.round((currentTokens / quotaTokens) * 100);

    console.warn(
      `[BUDGET ALERT] Org ${organizationId} reached ${threshold}% of token quota (${currentTokens}/${quotaTokens}, ${percent}%)`
    );

    await dispatchWebhookEvent(organizationId, "usage.budget_threshold", {
      organizationId,
      currentTokens,
      quotaTokens,
      percent,
      threshold,
    });
  } catch (err) {
    console.error("[BUDGET ALERT] webhook dispatch failed", err);
  }
}

/**
 * Exported for direct unit testing (pure functions, no I/O) - also used
 * internally by getCurrentPeriodUsage() as the fallback billing period when
 * an org has no subscription row yet.
 */
export function startOfMonth(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

export function endOfMonth(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth() + 1, 0, 23, 59, 59, 999);
}
