import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * checkBudget() budget alerts (IMPROVEMENTS item 16). Prisma and the webhook
 * dispatcher are mocked; the fake webhookEvent store below records what the
 * real dispatcher would persist, so the "already alerted this period" lookup
 * sees earlier alerts exactly as it would against the database.
 */

const QUOTA = 1_000;
const PERIOD_START = new Date("2026-12-01T00:00:00.000Z");
const PERIOD_END = new Date("2026-12-31T23:59:59.999Z");

let usedTokens = 0;
let sentEvents: Array<{ organizationId: string; threshold: number; createdAt: Date }> = [];

const dispatchMock = vi.fn(
  async (organizationId: string, _eventType: string, payload: Record<string, unknown>) => {
    sentEvents.push({ organizationId, threshold: payload.threshold as number, createdAt: new Date() });
  }
);

type FindFirstArgs = {
  where: {
    eventType: string;
    createdAt: { gte: Date };
    endpoint: { organizationId: string };
    payload: { path: string[]; equals: number };
  };
};

vi.mock("@/lib/prisma", () => ({
  prisma: {
    subscription: {
      findFirst: vi.fn(async () => ({
        currentPeriodStart: PERIOD_START,
        currentPeriodEnd: PERIOD_END,
        plan: { tokenQuota: QUOTA },
      })),
    },
    plan: { findUnique: vi.fn() },
    tokenUsage: {
      aggregate: vi.fn(async () => ({
        _sum: { inputTokens: usedTokens, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
      })),
    },
    webhookEvent: {
      findFirst: vi.fn(async ({ where }: FindFirstArgs) => {
        expect(where.eventType).toBe("usage.budget_threshold");
        expect(where.payload.path).toEqual(["payload", "threshold"]);
        const hit = sentEvents.find(
          (e) =>
            e.organizationId === where.endpoint.organizationId &&
            e.threshold === where.payload.equals &&
            e.createdAt >= where.createdAt.gte
        );
        return hit ? { id: "evt" } : null;
      }),
    },
  },
}));

vi.mock("@/lib/webhooks/dispatcher", () => ({
  dispatchWebhookEvent: (...args: Parameters<typeof dispatchMock>) => dispatchMock(...args),
}));

const { checkBudget } = await import("@/lib/ai/cost");

const ORG = "org-1";

beforeEach(() => {
  usedTokens = 0;
  sentEvents = [];
  dispatchMock.mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("checkBudget alerts", () => {
  it("sends no alert below 80%", async () => {
    usedTokens = 799;
    await expect(checkBudget(ORG)).resolves.toBeUndefined();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("sends the 80% alert once per period, not on every request", async () => {
    usedTokens = 850;
    await checkBudget(ORG);
    usedTokens = 900;
    await checkBudget(ORG);
    await checkBudget(ORG);

    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock.mock.calls[0]![1]).toBe("usage.budget_threshold");
    expect(dispatchMock.mock.calls[0]![2]).toMatchObject({ threshold: 80, percent: 85, quotaTokens: QUOTA });
  });

  it("sends a 100% alert when the quota is reached, and still throws", async () => {
    usedTokens = QUOTA;
    await expect(checkBudget(ORG)).rejects.toThrow("BUDGET_EXCEEDED");

    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock.mock.calls[0]![2]).toMatchObject({ threshold: 100, percent: 100 });
  });

  it("sends the 100% alert once even though every blocked request re-checks", async () => {
    usedTokens = 1_200;
    await expect(checkBudget(ORG)).rejects.toThrow("BUDGET_EXCEEDED");
    await expect(checkBudget(ORG)).rejects.toThrow("BUDGET_EXCEEDED");

    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });

  it("sends 80% then 100%, one of each, as usage climbs", async () => {
    for (const tokens of [810, 880, 950, 1_000, 1_050]) {
      usedTokens = tokens;
      await checkBudget(ORG).catch(() => null);
    }

    expect(dispatchMock.mock.calls.map((c) => c[2].threshold)).toEqual([80, 100]);
  });

  it("alerts again in a new billing period", async () => {
    usedTokens = 850;
    await checkBudget(ORG);
    // Pretend the earlier alert was sent before this period started.
    sentEvents[0]!.createdAt = new Date(PERIOD_START.getTime() - 1);
    await checkBudget(ORG);

    expect(dispatchMock).toHaveBeenCalledTimes(2);
  });

  it("still throws BUDGET_EXCEEDED when the alert dispatch fails", async () => {
    dispatchMock.mockRejectedValueOnce(new Error("network down"));
    usedTokens = QUOTA;
    await expect(checkBudget(ORG)).rejects.toThrow("BUDGET_EXCEEDED");
  });
});
