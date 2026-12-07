import { parse } from "dotenv";

/**
 * Logic behind `pnpm env:check` (scripts/env-check.ts).
 *
 * Reads an env file (default `.env.local`) and reports, per variable, what would stop the app
 * from working or leak something, before `pnpm dev` or a deploy finds out the hard way:
 * placeholders still copied from `.env.example`, malformed URLs and keys, half-configured
 * billing, secret keys in browser-exposed `NEXT_PUBLIC_` variables, and empty provider keys
 * that `getDefaultProvider()` (src/lib/ai/llm.ts) counts as configured while `resolveModel()`
 * rejects them.
 *
 * It never prints a value: every message names the variable only. Kept free of process and
 * filesystem access so it can be unit-tested; the script injects the file reader.
 *
 *   pnpm env:check [--file <path>] [--production] [--json]
 */

export type Env = Record<string, string | undefined>;

export type Level = "error" | "warning";

export type Finding = { level: Level; key: string; message: string };

export type EnvReport = {
  errors: number;
  warnings: number;
  aiProviders: string[];
  billing: string[];
  findings: Finding[];
};

export type CliResult = { code: number; stdout: string; stderr: string };

export const USAGE = `Usage:
  pnpm env:check [--file <path>] [--production] [--json]

  --file <path>   env file to check (default: .env.local)
  --production    also apply production rules (public https URL, live keys, RLS)
  --json          print the report as JSON
`;

/** Variables the app cannot start without (Supabase auth + Prisma). */
export const REQUIRED = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "DATABASE_URL",
] as const;

/** Same mapping as PROVIDER_ENV_KEYS in src/lib/ai/llm.ts. */
export const AI_PROVIDER_KEYS = {
  google: "GOOGLE_GENERATIVE_AI_API_KEY",
  groq: "GROQ_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
} as const;

/** Fragments of the placeholder values shipped in .env.example. */
const PLACEHOLDER_FRAGMENTS = [
  "your-project",
  "your-anon-key",
  "your-service-role-key",
  "postgres:password@",
  "yourdomain.com",
];

/** Secrets used for signing / auth; shorter than this is guessable. */
const SECRETS_MIN_32 = ["WEBHOOK_SIGNING_SECRET", "CRON_SECRET", "API_KEY_ENCRYPTION_SECRET"];

/** Expected value prefixes (Stripe's documented key formats). */
const PREFIXES: Record<string, string[]> = {
  STRIPE_SECRET_KEY: ["sk_", "rk_"],
  STRIPE_WEBHOOK_SECRET: ["whsec_"],
  NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: ["pk_"],
  STRIPE_PRICE_STARTER_MONTHLY: ["price_"],
  STRIPE_PRICE_STARTER_YEARLY: ["price_"],
  STRIPE_PRICE_PRO_MONTHLY: ["price_"],
  STRIPE_PRICE_PRO_YEARLY: ["price_"],
};

/** Value prefixes that are server secrets and must never reach the browser. */
const SECRET_VALUE_PREFIXES = ["sk_", "rk_", "whsec_"];

const isSet = (v: string | undefined): v is string => v !== undefined && v.trim() !== "";

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isPlaceholder(value: string): boolean {
  return PLACEHOLDER_FRAGMENTS.some((f) => value.includes(f));
}

function isLocalHost(url: URL): boolean {
  return ["localhost", "127.0.0.1", "0.0.0.0", "[::1]"].includes(url.hostname);
}

export function parseEnvFile(text: string): Env {
  return parse(text);
}

export function checkEnv(env: Env, opts: { production?: boolean } = {}): EnvReport {
  const findings: Finding[] = [];
  const error = (key: string, message: string) => findings.push({ level: "error", key, message });
  const warn = (key: string, message: string) => findings.push({ level: "warning", key, message });

  // Required variables.
  for (const key of REQUIRED) {
    if (!isSet(env[key])) error(key, "required but not set");
  }

  // Placeholders copied from .env.example, on any variable.
  for (const [key, value] of Object.entries(env)) {
    if (isSet(value) && isPlaceholder(value)) {
      const level = (REQUIRED as readonly string[]).includes(key) || key.endsWith("_URL") ? error : warn;
      level(key, "still holds the placeholder from .env.example");
    }
  }

  // URL shapes.
  const supabaseUrl = env.NEXT_PUBLIC_SUPABASE_URL;
  if (isSet(supabaseUrl) && !isPlaceholder(supabaseUrl)) {
    const url = parseUrl(supabaseUrl);
    if (!url || !["http:", "https:"].includes(url.protocol)) {
      error("NEXT_PUBLIC_SUPABASE_URL", "is not an http(s) URL");
    }
  }
  for (const key of ["DATABASE_URL", "DIRECT_URL"]) {
    const value = env[key];
    if (isSet(value) && !isPlaceholder(value) && !/^postgres(ql)?:\/\//.test(value)) {
      error(key, "must start with postgresql:// or postgres://");
    }
  }
  const appUrl = env.NEXT_PUBLIC_APP_URL;
  if (isSet(appUrl) && !parseUrl(appUrl)) error("NEXT_PUBLIC_APP_URL", "is not a valid URL");

  // AI providers. Empty-but-present keys are the trap: getDefaultProvider() checks
  // `!== undefined`, so it picks a provider that resolveModel() then refuses.
  const aiProviders: string[] = [];
  for (const [provider, key] of Object.entries(AI_PROVIDER_KEYS)) {
    const value = env[key];
    if (isSet(value)) aiProviders.push(provider);
    else if (value !== undefined) {
      warn(
        key,
        "is present but empty; getDefaultProvider() counts it as configured and chat will fail. Remove the line or fill it",
      );
    }
  }
  if (aiProviders.length === 0) {
    warn("AI", `no AI provider key set (${Object.values(AI_PROVIDER_KEYS).join(", ")}); chat is disabled`);
  }

  // Key formats.
  for (const [key, prefixes] of Object.entries(PREFIXES)) {
    const value = env[key];
    if (isSet(value) && !isPlaceholder(value) && !prefixes.some((p) => value.startsWith(p))) {
      error(key, `should start with ${prefixes.join(" or ")}`);
    }
  }

  // Server secrets in browser-exposed variables.
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith("NEXT_PUBLIC_") && isSet(value) && SECRET_VALUE_PREFIXES.some((p) => value.startsWith(p))) {
      error(key, "holds a server secret key, and NEXT_PUBLIC_ variables are shipped to the browser");
    }
  }
  if (isSet(env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY)) {
    error("NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY", "the service role key bypasses RLS and must never be NEXT_PUBLIC_");
  }

  // Billing: a provider is only usable with its webhook secret, or subscriptions never sync.
  const billing: string[] = [];
  if (isSet(env.STRIPE_SECRET_KEY)) {
    billing.push("stripe");
    if (!isSet(env.STRIPE_WEBHOOK_SECRET)) {
      error("STRIPE_WEBHOOK_SECRET", "required when STRIPE_SECRET_KEY is set; webhooks are rejected without it");
    }
    for (const key of Object.keys(PREFIXES).filter((k) => k.startsWith("STRIPE_PRICE_"))) {
      if (!isSet(env[key])) warn(key, "not set; subscriptions on this price cannot be mapped to a plan");
    }
  } else if (isSet(env.STRIPE_WEBHOOK_SECRET)) {
    warn("STRIPE_SECRET_KEY", "not set although STRIPE_WEBHOOK_SECRET is; Stripe billing stays off");
  }
  if (isSet(env.LEMONSQUEEZY_API_KEY)) {
    billing.push("lemonsqueezy");
    if (!isSet(env.LEMONSQUEEZY_WEBHOOK_SECRET)) {
      error("LEMONSQUEEZY_WEBHOOK_SECRET", "required when LEMONSQUEEZY_API_KEY is set; webhooks are rejected without it");
    }
  }

  // Secret strength.
  for (const key of SECRETS_MIN_32) {
    const value = env[key];
    if (isSet(value) && value.length < 32) warn(key, "shorter than 32 characters; generate one with openssl rand -base64 32");
  }
  if (!isSet(env.CRON_SECRET)) warn("CRON_SECRET", "not set; /api/cron/* routes answer 401 to every call");
  if (!isSet(env.WEBHOOK_SIGNING_SECRET)) warn("WEBHOOK_SIGNING_SECRET", "not set; outbound webhooks cannot be signed");

  if (opts.production) {
    const url = isSet(appUrl) ? parseUrl(appUrl) : null;
    if (!isSet(appUrl)) error("NEXT_PUBLIC_APP_URL", "required in production");
    else if (url && (url.protocol !== "https:" || isLocalHost(url))) {
      error("NEXT_PUBLIC_APP_URL", "must be a public https URL in production");
    }
    if (isSet(env.DATABASE_URL) && /[?&]pgbypassrls=true/.test(env.DATABASE_URL)) {
      warn("DATABASE_URL", "uses pgbypassrls=true, so RLS gives no protection (see docs/SECURITY.md)");
    }
    if (isSet(env.STRIPE_SECRET_KEY) && env.STRIPE_SECRET_KEY.startsWith("sk_test_")) {
      warn("STRIPE_SECRET_KEY", "is a test-mode key; real payments will not be taken");
    }
    if (!isSet(env.CRON_SECRET)) error("CRON_SECRET", "required in production");
  }

  const order: Record<Level, number> = { error: 0, warning: 1 };
  findings.sort((a, b) => order[a.level] - order[b.level]);
  return {
    errors: findings.filter((f) => f.level === "error").length,
    warnings: findings.filter((f) => f.level === "warning").length,
    aiProviders,
    billing,
    findings,
  };
}

export function renderReport(report: EnvReport, file: string): string {
  const lines = [`env:check ${file}`, ""];
  if (report.findings.length === 0) lines.push("No problems found.");
  for (const f of report.findings) {
    lines.push(`${f.level === "error" ? "ERROR  " : "WARNING"}  ${f.key}: ${f.message}`);
  }
  lines.push(
    "",
    `AI providers: ${report.aiProviders.length ? report.aiProviders.join(", ") : "none"}`,
    `Billing: ${report.billing.length ? report.billing.join(", ") : "none"}`,
    `${report.errors} error(s), ${report.warnings} warning(s)`,
  );
  return lines.join("\n") + "\n";
}

export function runEnvCheckCli(
  argv: string[],
  readFile: (path: string) => string | null,
): CliResult {
  let file = ".env.local";
  let production = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--production") production = true;
    else if (arg === "--json") json = true;
    else if (arg === "--file") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) return { code: 2, stdout: "", stderr: `--file needs a path\n${USAGE}` };
      file = next;
    } else if (arg === "--help" || arg === "-h") return { code: 0, stdout: USAGE, stderr: "" };
    else return { code: 2, stdout: "", stderr: `Unknown argument: ${arg}\n${USAGE}` };
  }

  const text = readFile(file);
  if (text === null) return { code: 2, stdout: "", stderr: `Cannot read ${file}\n${USAGE}` };

  const report = checkEnv(parseEnvFile(text), { production });
  const stdout = json ? JSON.stringify({ file, production, ...report }, null, 2) + "\n" : renderReport(report, file);
  return { code: report.errors > 0 ? 1 : 0, stdout, stderr: "" };
}
