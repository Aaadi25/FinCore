import { NextResponse, type NextRequest } from 'next/server';
import { isSameOriginRequest, SAFE_METHODS } from './lib/csrf';

/** Next.js 16 proxy (formerly middleware): reject cross-origin state-changing requests to the web server. */
export function proxy(request: NextRequest) {
  if (!SAFE_METHODS.has(request.method) && !isSameOriginRequest(request.headers)) {
    return NextResponse.json({ error: { code: 'FORBIDDEN', message: 'Cross-origin request blocked' } }, { status: 403 });
  }
  return NextResponse.next();
}

export const config = { matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'] };
