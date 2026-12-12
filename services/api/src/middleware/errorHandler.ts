import type { ErrorRequestHandler, RequestHandler } from 'express';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

/** Map Postgres trigger/constraint errors to safe domain errors. */
function fromPg(err: any): AppError | null {
  const msg: string = err?.message ?? '';
  if (err?.code === 'P0001') return new AppError('CONFLICT', 'Record is immutable');
  if (err?.code === 'P0002') return new AppError('CONFLICT', 'Ledger journal would be unbalanced');
  if (err?.code === 'P0003') return new AppError('CURRENCY_MISMATCH', 'Currency mismatch');
  if (err?.code === 'P0004') return new AppError('INVALID_STATE_TRANSITION', 'Invalid state transition');
  if (err?.code === '23514' && /available_non_negative|ledger_balance/.test(msg))
    return new AppError('INSUFFICIENT_FUNDS', 'Insufficient available balance');
  if (err?.code === '23505') return new AppError('CONFLICT', 'Duplicate resource');
  if (err?.code === '22P02') return new AppError('VALIDATION_FAILED', 'Malformed identifier');
  return null;
}

export const notFoundHandler: RequestHandler = (_req, res) => {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' }, requestId: res.locals.requestId });
};

/** Uniform error envelope. Stack traces and SQL never leave the server. */
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err?.type === 'entity.parse.failed') err = new AppError('VALIDATION_FAILED', 'Malformed JSON body');
  if (err?.type === 'entity.too.large') err = new AppError('VALIDATION_FAILED', 'Request body too large');
  const appErr = err instanceof AppError ? err : fromPg(err);
  if (!appErr) {
    logger.error({ err, requestId: res.locals.requestId, path: req.path }, 'unhandled error');
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' },
      requestId: res.locals.requestId,
    });
    return;
  }
  if (appErr.status >= 500) logger.error({ code: appErr.code, requestId: res.locals.requestId }, appErr.message);
  res.status(appErr.status).json({
    error: { code: appErr.code, message: appErr.message, ...(appErr.details ? { details: appErr.details } : {}) },
    requestId: res.locals.requestId,
  });
};
