import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import { AppError } from "@/lib/errors";

// Item 18: nothing deleted rows from rate_limit_windows, so the table grew by
// one row per org per bucket per active minute, forever.
const deleteManyMock: Mock = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    rateLimitWindow: { deleteMany: (...a: unknown[]) => deleteManyMock(...a) },
  },
}));

const { pruneRateLimitWindows, RATE_LIMIT_RETENTION_MS, RATE_LIMIT_WINDOW_MS } =
  await import("@/lib/rate-limit");

const NOW = new Date("2026-12-14T03:00:30.000Z");

beforeEach(() => {
  vi.clearAllMocks();
  deleteManyMock.mockResolvedValue({ count: 0 });
});

describe("pruneRateLimitWindows", () => {
  it("deletes only windows that started before now - retention", async () => {
    deleteManyMock.mockResolvedValue({ count: 42 });

    const deleted = await pruneRateLimitWindows(NOW);

    expect(deleted).toBe(42);
    expect(deleteManyMock).toHaveBeenCalledTimes(1);
    const arg = deleteManyMock.mock.calls[0]![0] as {
      where: { windowStart: { lt: Date } };
    };
    expect(Object.keys(arg.where)).toEqual(["windowStart"]);
    expect(Object.keys(arg.where.windowStart)).toEqual(["lt"]);
    expect(arg.where.windowStart.lt.toISOString()).toBe(
      new Date(NOW.getTime() - RATE_LIMIT_RETENTION_MS).toISOString()
    );
  });

  it("never reaches the window that is still counting", async () => {
    await pruneRateLimitWindows(NOW);
    const cutoff = (deleteManyMock.mock.calls[0]![0] as { where: { windowStart: { lt: Date } } })
      .where.windowStart.lt;
    const currentWindow = Math.floor(NOW.getTime() / RATE_LIMIT_WINDOW_MS) * RATE_LIMIT_WINDOW_MS;
    expect(cutoff.getTime()).toBeLessThanOrEqual(currentWindow - RATE_LIMIT_WINDOW_MS);
  });

  it("honours a custom retention", async () => {
    await pruneRateLimitWindows(NOW, 5 * 60_000);
    const cutoff = (deleteManyMock.mock.calls[0]![0] as { where: { windowStart: { lt: Date } } })
      .where.windowStart.lt;
    expect(cutoff.toISOString()).toBe("2026-12-14T02:55:30.000Z");
  });

  it("refuses a retention shorter than one window instead of resetting live limits", async () => {
    await expect(pruneRateLimitWindows(NOW, 1_000)).rejects.toBeInstanceOf(AppError);
    await expect(pruneRateLimitWindows(NOW, Number.NaN)).rejects.toBeInstanceOf(AppError);
    expect(deleteManyMock).not.toHaveBeenCalled();
  });
});
