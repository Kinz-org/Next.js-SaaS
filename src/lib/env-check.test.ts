import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { checkEnv, parseEnvFile, runEnvCheckCli, type Env } from "./env-check";

const VALID: Env = {
  NEXT_PUBLIC_SUPABASE_URL: "https://abc.supabase.co",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "eyJhbGciOiJIUzI1NiJ9.test",
  DATABASE_URL: "postgresql://app:s3cret@db.abc.supabase.co:5432/postgres",
  GOOGLE_GENERATIVE_AI_API_KEY: "AIzaTest123",
};

const keysAt = (env: Env, level: "error" | "warning", production = false) =>
  checkEnv(env, { production })
    .findings.filter((f) => f.level === level)
    .map((f) => f.key);

const toFile = (env: Env) =>
  Object.entries(env)
    .map(([k, v]) => `${k}=${v ?? ""}`)
    .join("\n");

const cli = (env: Env, ...args: string[]) =>
  runEnvCheckCli(["--file", "x.env", ...args], (p) => (p === "x.env" ? toFile(env) : null));

const EXAMPLE = readFileSync(path.resolve(__dirname, "../../.env.example"), "utf8");

describe("checkEnv", () => {
  it("accepts a minimal working setup with no errors", () => {
    const report = checkEnv(VALID);
    expect(report.errors).toBe(0);
    expect(report.aiProviders).toEqual(["google"]);
    expect(report.billing).toEqual([]);
  });

  it("flags each missing required variable", () => {
    expect(keysAt({}, "error")).toEqual(
      expect.arrayContaining(["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "DATABASE_URL"]),
    );
  });

  it("treats the .env.example placeholders as errors on required variables", () => {
    const errors = keysAt(parseEnvFile(EXAMPLE), "error");
    expect(errors).toEqual(
      expect.arrayContaining(["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "DATABASE_URL"]),
    );
  });

  it("warns about an empty-but-present provider key, which getDefaultProvider() would pick", () => {
    const env = { ...VALID, GROQ_API_KEY: "" };
    expect(keysAt(env, "warning")).toContain("GROQ_API_KEY");
    expect(checkEnv(env).errors).toBe(0);
    expect(checkEnv(env).aiProviders).toEqual(["google"]);
  });

  it("warns when no AI provider is configured", () => {
    const noAi = { ...VALID };
    delete noAi.GOOGLE_GENERATIVE_AI_API_KEY;
    expect(keysAt(noAi, "warning")).toContain("AI");
  });

  it("rejects malformed URLs", () => {
    expect(keysAt({ ...VALID, NEXT_PUBLIC_SUPABASE_URL: "abc.supabase.co" }, "error")).toContain(
      "NEXT_PUBLIC_SUPABASE_URL",
    );
    expect(keysAt({ ...VALID, DATABASE_URL: "mysql://x@y/z" }, "error")).toContain("DATABASE_URL");
  });

  it("requires the Stripe webhook secret when Stripe is on", () => {
    const env = { ...VALID, STRIPE_SECRET_KEY: "sk_test_abc" };
    expect(keysAt(env, "error")).toContain("STRIPE_WEBHOOK_SECRET");
    expect(checkEnv(env).billing).toEqual(["stripe"]);
    expect(keysAt({ ...env, STRIPE_WEBHOOK_SECRET: "whsec_abc" }, "error")).not.toContain("STRIPE_WEBHOOK_SECRET");
  });

  it("requires the Lemon Squeezy webhook secret when Lemon Squeezy is on", () => {
    expect(keysAt({ ...VALID, LEMONSQUEEZY_API_KEY: "ls_abc" }, "error")).toContain("LEMONSQUEEZY_WEBHOOK_SECRET");
  });

  it("checks Stripe key prefixes", () => {
    const env = { ...VALID, STRIPE_SECRET_KEY: "pk_live_abc", STRIPE_WEBHOOK_SECRET: "whsec_x", STRIPE_PRICE_PRO_MONTHLY: "prod_1" };
    expect(keysAt(env, "error")).toEqual(expect.arrayContaining(["STRIPE_SECRET_KEY", "STRIPE_PRICE_PRO_MONTHLY"]));
  });

  it("flags a server secret in a NEXT_PUBLIC_ variable", () => {
    expect(keysAt({ ...VALID, NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: "sk_live_abc" }, "error")).toContain(
      "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY",
    );
    expect(keysAt({ ...VALID, NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY: "eyJx" }, "error")).toContain(
      "NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY",
    );
  });

  it("warns about short signing secrets", () => {
    expect(keysAt({ ...VALID, CRON_SECRET: "short" }, "warning")).toContain("CRON_SECRET");
    expect(keysAt({ ...VALID, CRON_SECRET: "x".repeat(32) }, "warning")).not.toContain("CRON_SECRET");
  });

  it("applies production rules only with --production", () => {
    const env = { ...VALID, NEXT_PUBLIC_APP_URL: "http://localhost:3000", CRON_SECRET: "x".repeat(32) };
    expect(keysAt(env, "error")).not.toContain("NEXT_PUBLIC_APP_URL");
    expect(keysAt(env, "error", true)).toContain("NEXT_PUBLIC_APP_URL");
    expect(keysAt({ ...env, NEXT_PUBLIC_APP_URL: "https://app.example.com" }, "error", true)).not.toContain(
      "NEXT_PUBLIC_APP_URL",
    );
    const bypass = { ...env, DATABASE_URL: `${VALID.DATABASE_URL}?pgbypassrls=true` };
    expect(keysAt(bypass, "warning", true)).toContain("DATABASE_URL");
    expect(keysAt(bypass, "warning")).not.toContain("DATABASE_URL");
  });

  it("lists errors before warnings", () => {
    const levels = checkEnv({ GROQ_API_KEY: "" }).findings.map((f) => f.level);
    expect(levels.indexOf("warning")).toBeGreaterThan(levels.lastIndexOf("error"));
  });
});

describe("runEnvCheckCli", () => {
  it("exits 0 on a working setup and names the providers", () => {
    const r = cli(VALID);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("AI providers: google");
  });

  it("exits 1 on errors", () => {
    expect(cli({ ...VALID, STRIPE_SECRET_KEY: "sk_test_abc" }).code).toBe(1);
  });

  it("never prints a value", () => {
    const r = runEnvCheckCli(["--file", ".env.example"], () => EXAMPLE);
    const r2 = cli({ ...VALID, STRIPE_SECRET_KEY: "sk_test_SECRETVALUE", NEXT_PUBLIC_X: "sk_live_OTHERSECRET" });
    for (const out of [r.stdout + r.stderr, r2.stdout + r2.stderr]) {
      for (const leaked of ["your-anon-key", "your-service-role-key", "postgres:password", "SECRETVALUE", "OTHERSECRET", "s3cret", "AIzaTest123"]) {
        expect(out).not.toContain(leaked);
      }
    }
    expect(r.code).toBe(1);
  });

  it("prints JSON with counts and findings", () => {
    const r = runEnvCheckCli(["--file", ".env.example", "--json"], () => EXAMPLE);
    const parsed = JSON.parse(r.stdout);
    expect(typeof parsed.errors).toBe("number");
    expect(typeof parsed.warnings).toBe("number");
    expect(parsed.errors).toBeGreaterThan(0);
    for (const f of parsed.findings) {
      expect(Object.keys(f).sort()).toEqual(["key", "level", "message"]);
    }
  });

  it("exits 2 on bad usage or an unreadable file", () => {
    expect(runEnvCheckCli(["--nope"], () => "").code).toBe(2);
    expect(runEnvCheckCli(["--file"], () => "").code).toBe(2);
    const missing = runEnvCheckCli(["--file", "missing.env"], () => null);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("Usage");
  });
});
