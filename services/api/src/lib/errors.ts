/**
 * Stable, documented error codes (see docs/API_CONTRACTS.md#error-codes).
 * Clients branch on `code`, never on `message`.
 */
export const ErrorCodes = {
  VALIDATION_FAILED: 422,
  UNAUTHENTICATED: 401,
  TOKEN_EXPIRED: 401,
  INVALID_CREDENTIALS: 401,
  MFA_REQUIRED: 401,
  MFA_INVALID: 401,
  ACCOUNT_LOCKED: 423,
  REAUTH_REQUIRED: 403,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  IDEMPOTENCY_KEY_REQUIRED: 400,
  IDEMPOTENCY_KEY_REUSED: 422,
  IDEMPOTENCY_IN_PROGRESS: 409,
  INSUFFICIENT_FUNDS: 422,
  CURRENCY_MISMATCH: 422,
  WALLET_NOT_ACTIVE: 422,
  LIMIT_EXCEEDED: 422,
  INVALID_STATE_TRANSITION: 409,
  REFUND_EXCEEDS_PAYMENT: 422,
  WEBHOOK_SIGNATURE_INVALID: 400,
  RATE_LIMITED: 429,
  AI_DISABLED: 503,
  AI_UNAVAILABLE: 503,
  AI_BUDGET_EXCEEDED: 429,
  DEPENDENCY_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500,
} as const;

export type ErrorCode = keyof typeof ErrorCodes;

export class AppError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.status = ErrorCodes[code];
  }
}

export const notFound = (what: string) => new AppError('NOT_FOUND', `${what} not found`);
export const forbidden = (msg = 'You do not have permission for this action') => new AppError('FORBIDDEN', msg);
