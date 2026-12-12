import pino from 'pino';
import { config } from '../config/index.js';

/** Structured JSON logs. Sensitive fields are redacted at the logger level, not per call site. */
export const logger = pino({
  level: config.NODE_ENV === 'test' ? 'silent' : config.LOG_LEVEL,
  base: { service: 'fincore-api' },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-simpay-signature"]',
      '*.password',
      '*.otp',
      '*.code',
      '*.refreshToken',
      '*.token',
      '*.apiKey',
    ],
    censor: '[REDACTED]',
  },
});
