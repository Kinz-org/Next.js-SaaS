import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * checkBudget() with two live subscriptions (IMPROVEMENTS item 17). The quota
 * and the billing period must come from the same subscription: the newest.
 *
 * The fake findFirst behaves like the database: with
 * `orderBy: { createdAt: "desc" }` it returns the newest row, without an
 * orderBy it returns whichever row happens to come first in storage.
 */

type Sub = {
  id: string;
  createdAt: Date;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  plan: { tokenQuota: number };
};

const OLD_SUB: Sub = {
  id: "sub-old",
  createdAt: new Date("2026-11-01T00:00:00.000Z"),
  currentPeriodStart: new Date("2026-11-01T00:00:00.000Z"),
  currentPeriodEnd: new Date("2026-11-30T23:59:59.999Z"),
  plan: { tokenQuota: 1_000 },
};

const NEW_SUB: Sub = {
  id: "sub-new",
  createdAt: new Date("2026-12-01T00:00:00.000Z"),
  currentPeriodStart: new Date("2026-12-01T00:00:00.000Z"),
  currentPeriodEnd: new Date("2026-12-31T23:59:59.999Z"),
  plan: { tokenQuota: 10_000 },
};

let storage: Sub[] = [];
let usedTokens = 0;

type SubFindFirstArgs = { orderBy?: { createdAt?: "asc" | "desc" } };
type AggregateArgs = { where: { createdAt: { gte: Date; lte: Date } } };

const subFindFirst = vi.fn(async (args: SubFindFirstArgs) => {
  if (args.orderBy?.createdAt === "desc") {
    return [...storage].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null;
  }
  return storage[0] ?? null;
});

const aggregate = vi.fn(async (_args: AggregateArgs) => ({
  _sum: { inputTokens: usedTokens, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    subscription: { findFirst: (args: SubFindFirstArgs) => subFindFirst(args) },
    plan: { findUnique: vi.fn() },
    tokenUsage: { aggregate: (args: AggregateArgs) => aggregate(args) },
    webhookEvent: { findFirst: vi.fn(async () => null) },
  },
}));

vi.mock("@/lib/webhooks/dispatcher", () => ({
  dispatchWebhookEvent: vi.fn(async () => undefined),
}));

const { checkBudget, getCurrentPeriodUsage } = await import("@/lib/ai/cost");

const ORG = "org-1";

beforeEach(() => {
  subFindFirst.mockClear();
  aggregate.mockClear();
  // Above the old plan's quota, well under the new one's.
  usedTokens = 5_000;
});

describe.each([
  ["oldest stored first", () => [OLD_SUB, NEW_SUB]],
  ["newest stored first", () => [NEW_SUB, OLD_SUB]],
])("checkBudget with two live subscriptions (%s)", (_label, order) => {
  beforeEach(() => {
    storage = order();
  });

  it("uses the newest plan's quota", async () => {
    await expect(checkBudget(ORG)).resolves.toBeUndefined();
  });

  it("measures usage over the newest subscription's period", async () => {
    await checkBudget(ORG);

    expect(aggregate).toHaveBeenCalledTimes(1);
    expect(aggregate.mock.calls[0]![0].where.createdAt).toEqual({
      gte: NEW_SUB.currentPeriodStart,
      lte: NEW_SUB.currentPeriodEnd,
    });
  });

  it("reads the subscription once, so quota and period cannot disagree", async () => {
    await checkBudget(ORG);
    expect(subFindFirst).toHaveBeenCalledTimes(1);
  });

  it("getCurrentPeriodUsage agrees on the period", async () => {
    const usage = await getCurrentPeriodUsage(ORG);
    expect(usage.periodStart).toEqual(NEW_SUB.currentPeriodStart);
    expect(usage.periodEnd).toEqual(NEW_SUB.currentPeriodEnd);
  });
});
