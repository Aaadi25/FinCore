import { config } from '../config/index.js';
import { AppError } from './errors.js';

/**
 * HTTP client for the FastAPI analytics service. Internal calls are authenticated with a service
 * token, carry the request id, have a hard timeout and bounded retries for idempotent calls only.
 */
export interface AnalyticsClient {
  post<T>(path: string, body: unknown, opts?: { requestId?: string; retries?: number; timeoutMs?: number }): Promise<T>;
  get<T>(path: string, opts?: { requestId?: string }): Promise<T>;
}

export const httpAnalyticsClient: AnalyticsClient = {
  async post<T>(path: string, body: unknown, opts: { requestId?: string; retries?: number; timeoutMs?: number } = {}) {
    const retries = opts.retries ?? 2;
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch(`${config.ANALYTICS_URL}${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${config.INTERNAL_SERVICE_TOKEN}`,
            ...(opts.requestId ? { 'x-request-id': opts.requestId } : {}),
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
        });
        if (res.status >= 500) throw new Error(`analytics ${res.status}`);
        const json = (await res.json()) as any;
        if (!res.ok) throw new AppError('VALIDATION_FAILED', json?.detail?.[0]?.msg ?? json?.error?.message ?? 'Analytics rejected the request');
        return json as T;
      } catch (e) {
        if (e instanceof AppError) throw e;
        lastErr = e;
        if (attempt < retries) await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
      }
    }
    throw new AppError('DEPENDENCY_UNAVAILABLE', `Analytics service unavailable: ${(lastErr as Error)?.message ?? 'unknown'}`);
  },
  async get<T>(path: string, opts: { requestId?: string } = {}) {
    try {
      const res = await fetch(`${config.ANALYTICS_URL}${path}`, {
        headers: { authorization: `Bearer ${config.INTERNAL_SERVICE_TOKEN}`, ...(opts.requestId ? { 'x-request-id': opts.requestId } : {}) },
        signal: AbortSignal.timeout(5000),
      });
      if (res.status === 404) throw new AppError('NOT_FOUND', 'Not found');
      if (!res.ok) throw new Error(`analytics ${res.status}`);
      return (await res.json()) as T;
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new AppError('DEPENDENCY_UNAVAILABLE', 'Analytics service unavailable');
    }
  },
};

let client: AnalyticsClient = httpAnalyticsClient;
export const analytics = () => client;
export const setAnalyticsClient = (c: AnalyticsClient) => (client = c);
