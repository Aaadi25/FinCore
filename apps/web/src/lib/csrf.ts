/**
 * CSRF origin check for state-changing requests that reach the Next.js server (server actions, route handlers).
 * Behind a proxy (Render, Caddy, Vercel) `request.nextUrl.origin` is the INTERNAL address, so it must not be used.
 * Compare the browser's Origin host with the public host the proxy forwarded (X-Forwarded-Host, else Host).
 */
export function isSameOriginRequest(headers: { get(name: string): string | null }): boolean {
  const origin = headers.get('origin');
  if (!origin) return false; // browsers always send Origin on cross-site and same-site unsafe requests
  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  // X-Forwarded-Host may be a list ("public.example.com, internal:3000"): the first entry is the client-facing host
  const forwarded = headers.get('x-forwarded-host')?.split(',')[0]?.trim().toLowerCase();
  const host = (forwarded || headers.get('host') || '').toLowerCase();
  return !!host && originHost === host;
}

export const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
