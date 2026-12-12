import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { z } from 'zod';
import { AppError } from './errors.js';

/** Consistent success envelope: { data, meta?, requestId } */
export function ok(res: Response, data: unknown, status = 200, meta?: Record<string, unknown>) {
  res.status(status).json({ data, ...(meta ? { meta } : {}), requestId: res.locals.requestId });
}

export const asyncH =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };

export function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw new AppError(
      'VALIDATION_FAILED',
      'Request validation failed',
      r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  return r.data;
}

/** Cursor pagination: ?limit=1..100&cursor=<opaque> (base64 of "createdAt|id"). */
export const pageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(200).optional(),
});

export function decodeCursor(cursor?: string): { ts: string; id: string } | null {
  if (!cursor) return null;
  try {
    const [ts, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
    if (!ts || !id || Number.isNaN(Date.parse(ts))) throw new Error();
    return { ts, id };
  } catch {
    throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
  }
}

export function encodeCursor(row: { created_at: Date | string; id: string }): string {
  const ts = row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at;
  return Buffer.from(`${ts}|${row.id}`).toString('base64url');
}

export function pageMeta<T extends { created_at: Date | string; id: string }>(rows: T[], limit: number) {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  return { items, meta: { limit, nextCursor: hasMore ? encodeCursor(items[items.length - 1]) : null } };
}

export const uuid = z.uuid();
export const idParam = z.object({ id: z.uuid() });
