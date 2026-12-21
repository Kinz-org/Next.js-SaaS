import { NextRequest, NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";
import { safeRedirectPath } from "@/lib/http/safe-redirect";

/**
 * Supabase OAuth callback handler.
 *
 * Exchanges the `code` param for a session, then redirects to the original page
 * (or /dashboard if no redirect was specified). The target must be a path on
 * this app's own origin: anything else (absolute, protocol-relative,
 * `javascript:`) falls back to /dashboard, so `?redirect=` is not an open redirect.
 */

export async function GET(req: NextRequest) {
  const code = req.nextUrl.searchParams.get("code");
  const redirect = safeRedirectPath(req.nextUrl.searchParams.get("redirect"), req.url);

  if (code) {
    const supabase = await supabaseServer();
    await supabase.auth.exchangeCodeForSession(code);
  }

  return NextResponse.redirect(new URL(redirect, req.url));
}
