import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import type { NextRequest } from "next/server";

// Item 18: the nightly usage-meter cron is where elapsed rate-limit windows
// get pruned. These tests pin that it does, and that a prune failure does not
// fail the usage rollup.
const findManyMock: Mock = vi.fn();
const deleteManyMock: Mock = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    organization: { findMany: (...a: unknown[]) => findManyMock(...a) },
    rateLimitWindow: { deleteMany: (...a: unknown[]) => deleteManyMock(...a) },
  },
}));

const rollupMock: Mock = vi.fn();
vi.mock("@/lib/billing/metering", () => ({
  rollupCurrentPeriod: (...a: unknown[]) => rollupMock(...a),
}));

const { GET } = await import("@/app/api/cron/usage-meter/route");

const CRON_SECRET = "cron-secret-for-tests"; // gitleaks:allow - test fixture

function cronRequest(auth: string = `Bearer ${CRON_SECRET}`): NextRequest {
  return new Request("https://app.test/api/cron/usage-meter", {
    headers: { authorization: auth },
  }) as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CRON_SECRET = CRON_SECRET;
  findManyMock.mockResolvedValue([{ id: "org-1" }, { id: "org-2" }]);
  rollupMock.mockResolvedValue(undefined);
  deleteManyMock.mockResolvedValue({ count: 7 });
});

describe("cron/usage-meter", () => {
  it("rejects a request without the cron secret and prunes nothing", async () => {
    const res = await GET(cronRequest("Bearer wrong"));
    expect(res.status).toBe(401);
    expect(deleteManyMock).not.toHaveBeenCalled();
    expect(rollupMock).not.toHaveBeenCalled();
  });

  it("rolls up every org and prunes elapsed rate-limit windows", async () => {
    const res = await GET(cronRequest());
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, processed: 2, succeeded: 2, failed: 0 });
    expect(body.rateLimitWindowsPruned).toBe(7);
    expect(deleteManyMock).toHaveBeenCalledTimes(1);
    const arg = deleteManyMock.mock.calls[0]![0] as { where: { windowStart: { lt: Date } } };
    expect(arg.where.windowStart.lt).toBeInstanceOf(Date);
    expect(arg.where.windowStart.lt.getTime()).toBeLessThan(Date.now());
  });

  it("still reports the rollup when the prune fails", async () => {
    deleteManyMock.mockRejectedValue(new Error("db down"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await GET(cronRequest());

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, succeeded: 2, rateLimitWindowsPruned: null });
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });
});
