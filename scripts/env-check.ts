/**
 * Check an env file for problems before running or deploying the app, offline.
 * Never prints a value, only variable names.
 *
 * Usage:
 *   pnpm env:check                       # checks .env.local
 *   pnpm env:check --file .env.production --production
 *   pnpm env:check --json
 *
 * Exit codes: 0 no errors (warnings allowed), 1 errors found, 2 bad usage or unreadable file.
 * Logic lives in src/lib/env-check.ts so it can be unit-tested.
 */

import { readFileSync } from "node:fs";

import { runEnvCheckCli } from "../src/lib/env-check";

const result = runEnvCheckCli(process.argv.slice(2), (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
});
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exit(result.code);
