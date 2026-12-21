import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import { NextRequest } from "next/server";

// docs/IMPROVEMENTS.md item 21: the OAuth callback passed `redirect` straight to
// `new URL(redirect, req.url)`, so `?redirect=https://evil.example` sent a
// freshly signed-in user off-site. These tests pin the Location header to the
// app's own origin.
const exchangeCodeForSessionMock: Mock = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  supabaseServer: async () => ({
    auth: { exchangeCodeForSession: (...a: unknown[]) => exchangeCodeForSessionMock(...a) },
  }),
}));

const { GET } = await import("@/app/api/auth/callback/route");

const ORIGIN = "https://app.example.com";
const get = (params: { code?: string; redirect?: string } = {}) => {
  const url = new URL("/api/auth/callback", ORIGIN);
  if (params.code !== undefined) url.searchParams.set("code", params.code);
  if (params.redirect !== undefined) url.searchParams.set("redirect", params.redirect);
  return GET(new NextRequest(url));
};

beforeEach(() => {
  exchangeCodeForSessionMock.mockReset().mockResolvedValue({ data: {}, error: null });
});

describe("GET /api/auth/callback redirect target", () => {
  it.each([
    "https://evil.example",
    "//evil.example",
    "/\\evil.example",
    "/\t/evil.example",
    "javascript:alert(1)",
  ])("keeps %j on the app's own origin", async (redirect) => {
    const res = await get({ code: "abc", redirect });
    expect(res.status).toBe(307);
    const location = new URL(res.headers.get("location")!);
    expect(location.origin).toBe(ORIGIN);
    expect(location.pathname).toBe("/dashboard");
  });

  it("keeps a same-origin path with its query", async () => {
    const res = await get({ code: "abc", redirect: "/dashboard/agents?tab=new" });
    expect(res.headers.get("location")).toBe(`${ORIGIN}/dashboard/agents?tab=new`);
  });

  it("defaults to /dashboard when no redirect is given", async () => {
    const res = await get({ code: "abc" });
    expect(res.headers.get("location")).toBe(`${ORIGIN}/dashboard`);
  });

  it("exchanges the code for a session before redirecting", async () => {
    await get({ code: "abc", redirect: "/dashboard" });
    expect(exchangeCodeForSessionMock).toHaveBeenCalledWith("abc");
  });

  it("skips the exchange when no code is present", async () => {
    const res = await get({ redirect: "https://evil.example" });
    expect(exchangeCodeForSessionMock).not.toHaveBeenCalled();
    expect(res.headers.get("location")).toBe(`${ORIGIN}/dashboard`);
  });
});
