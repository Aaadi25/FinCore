import { z } from 'zod';

/**
 * All configuration comes from the environment (12-factor). Secrets are injected at runtime
 * (Docker secrets / CI secrets) and never committed. Validation fails fast on boot.
 */
const bool = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4000),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be >= 32 chars'),
  JWT_REFRESH_SECRET: z.string().min(32),
  ACCESS_TOKEN_TTL_SEC: z.coerce.number().int().default(900),
  REFRESH_TOKEN_TTL_SEC: z.coerce.number().int().default(60 * 60 * 24 * 7),
  REAUTH_TTL_SEC: z.coerce.number().int().default(300),
  CORS_ORIGINS: z.string().default('http://localhost:3000'),
  WEBHOOK_SECRET_SIMPAY: z.string().min(16),
  WEBHOOK_TOLERANCE_SEC: z.coerce.number().int().default(300),
  ANALYTICS_URL: z.string().default('http://localhost:8000'),
  INTERNAL_SERVICE_TOKEN: z.string().min(16),
  TRANSFER_CONFIRM_THRESHOLD: z.string().default('1000.00'),
  TRANSFER_DAILY_LIMIT: z.string().default('10000.00'),
  TRANSFER_FEE_FIXED: z.string().default('0.00'),
  TRANSFER_FEE_BPS: z.coerce.number().int().min(0).max(1000).default(0),
  DEV_EXPOSE_OTP: bool, // dev/test only: return simulated OTP in response for demos
  QUEUE_INLINE: bool, // tests: run jobs synchronously instead of via BullMQ
  // ---- AI ----
  AI_ENABLED: bool,
  LLM_PROVIDER: z.enum(['mock', 'openai_compatible']).default('mock'),
  LLM_BASE_URL: z.string().default('http://localhost:11434/v1'),
  LLM_API_KEY: z.string().optional(),
  LLM_MODEL: z.string().default('mock-fin-1'),
  LLM_FALLBACK_MODEL: z.string().optional(),
  LLM_TIMEOUT_MS: z.coerce.number().int().default(15000),
  LLM_MAX_OUTPUT_TOKENS: z.coerce.number().int().default(600),
  LLM_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  AI_DAILY_BUDGET_USD: z.coerce.number().default(5),
  AI_RATE_LIMIT_PER_MIN: z.coerce.number().int().default(20),
  LOG_LEVEL: z.string().default('info'),
});

export type AppConfig = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${fields}`);
  }
  if (parsed.data.NODE_ENV === 'production' && parsed.data.DEV_EXPOSE_OTP) {
    throw new Error('DEV_EXPOSE_OTP must never be enabled in production');
  }
  return parsed.data;
}

export const config = loadConfig();
