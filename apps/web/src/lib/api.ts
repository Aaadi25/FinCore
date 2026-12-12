import { getSession, setSession } from './session';
import type { ApiErrorBody } from './types';

export const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000';
/** >= 60 s: free-tier hosts (e.g. Render) can take ~50 s to wake a sleeping API. */
export const API_TIMEOUT_MS = Math.max(60_000, Number(process.env.NEXT_PUBLIC_API_TIMEOUT_MS) || 60_000);

function withTimeout(signal?: AbortSignal): AbortSignal {
  const t = AbortSignal.timeout(API_TIMEOUT_MS);
  return signal && 'any' in AbortSignal ? AbortSignal.any([signal, t]) : (signal ?? t);
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly requestId?: string,
  ) {
    super(message);
  }
}

/** User-facing message per stable error code; never shows raw server internals. */
export function friendly(err: unknown): string {
  if (!(err instanceof ApiError)) return 'Something went wrong. Please try again.';
  const map: Record<string, string> = {
    INSUFFICIENT_FUNDS: 'Not enough available balance for this transfer (including the fee).',
    LIMIT_EXCEEDED: 'This exceeds your limit.',
    REAUTH_REQUIRED: 'Please confirm it is you to continue.',
    MFA_INVALID: 'That verification code is invalid or has expired.',
    INVALID_CREDENTIALS: 'Email or password is incorrect.',
    ACCOUNT_LOCKED: 'Too many attempts. Your account is temporarily locked.',
    IDEMPOTENCY_IN_PROGRESS: 'Your previous request is still processing.',
    DEPENDENCY_UNAVAILABLE: 'A partner service is unavailable. Please retry shortly.',
    RATE_LIMITED: 'Too many requests. Please wait a moment.',
    TIMEOUT: 'FinCore is taking too long to respond (it may be waking up). Please retry.',
    FORBIDDEN: 'You do not have permission for this action.',
  };
  return map[err.code] ?? err.message;
}

let refreshing: Promise<boolean> | null = null;
async function tryRefresh(): Promise<boolean> {
  const s = getSession();
  if (!s) return false;
  refreshing ??= fetch(`${API_URL}/v1/auth/refresh`, { signal: withTimeout(), method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refreshToken: s.refreshToken }) })
    .then(async (r) => {
      if (!r.ok) {
        setSession(null);
        return false;
      }
      const j = await r.json();
      setSession({ accessToken: j.data.accessToken, refreshToken: j.data.refreshToken, user: j.data.user });
      return true;
    })
    .finally(() => (refreshing = null));
  return refreshing;
}

export interface RequestOpts {
  method?: string;
  body?: unknown;
  idempotencyKey?: string;
  reauthToken?: string;
  auth?: boolean;
  signal?: AbortSignal;
  raw?: boolean;
}

export async function apiFetch<T = any>(path: string, opts: RequestOpts = {}, retried = false): Promise<{ data: T; meta?: any; headers: Headers }> {
  const s = getSession();
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.auth !== false && s) headers.authorization = `Bearer ${s.accessToken}`;
  if (opts.idempotencyKey) headers['idempotency-key'] = opts.idempotencyKey;
  if (opts.reauthToken) headers['x-reauth-token'] = opts.reauthToken;
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, { method: opts.method ?? 'GET', headers, body: opts.body ? JSON.stringify(opts.body) : undefined, signal: withTimeout(opts.signal) });
  } catch (e) {
    if ((e as Error)?.name === 'TimeoutError') throw new ApiError(0, 'TIMEOUT', 'FinCore is taking too long to respond (it may be waking up). Please retry.');
    throw new ApiError(0, 'NETWORK', 'Cannot reach FinCore. Check your connection.');
  }
  if (res.status === 401 && !retried && opts.auth !== false && (await tryRefresh())) return apiFetch<T>(path, opts, true);
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const e = (json as ApiErrorBody).error ?? { code: 'ERROR', message: res.statusText };
    throw new ApiError(res.status, e.code, e.message, e.details, (json as ApiErrorBody).requestId);
  }
  return { data: json.data as T, meta: json.meta, headers: res.headers };
}

export const newIdempotencyKey = () => `web-${crypto.randomUUID()}`;
