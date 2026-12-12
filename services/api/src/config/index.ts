import { readFileSync } from 'node:fs';
import { z } from 'zod';

/**
 * All configuration comes from the environment (12-factor). Secrets are injected at runtime
 * (Docker secrets / CI secrets) and never committed. Validation fails fast on boot.
 */
const bool = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');
const boolDefaultTrue = z
  .string()
  .optional()
  .transform((v) => (v === undefined ? true : v === 'true' || v === '1'));

/**
 * Safe local defaults: with nothing but .env.example (or even an empty .env) the app starts in
 * development. These placeholders are REFUSED when NODE_ENV=production (see loadConfig).
 */
const DEV_SECRET_DEFAULTS: Record<string, string> = {
  JWT_ACCESS_SECRET: 'dev-only-access-secret-change-me-0123456789',
  JWT_REFRESH_SECRET: 'dev-only-refresh-secret-change-me-012345678',
  WEBHOOK_SECRET_SIMPAY: 'whsec_dev_only_change_me_0123',
  INTERNAL_SERVICE_TOKEN: 'dev-only-internal-token-0123456789',
};

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4000),
  DATABASE_URL: z.string().min(1).default('postgres://fincore:fincore@localhost:5433/fincore'),
  // Redis is OPTIONAL: unset/empty => jobs run in-process (QUEUE_INLINE), no worker needed
  REDIS_URL: z.string().optional(),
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
  TRANSFER_FEE_FIXED: z.string().default('0.25'),
  TRANSFER_FEE_BPS: z.coerce.number().int().min(0).max(1000).default(50),
  DEV_EXPOSE_OTP: bool, // dev/test only: return simulated OTP in response for demos
  QUEUE_INLINE: bool, // tests: run jobs synchronously instead of via BullMQ
  // ---- AI ----
  AI_ENABLED: boolDefaultTrue,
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
  AUTH_RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).default(10), // per IP, auth endpoints
  LOG_LEVEL: z.string().default('info'),
});

export type AppConfig = z.infer<typeof schema>;

/**
 * Docker/K8s secret injection: for any KEY, if KEY_FILE is set (e.g. /run/secrets/jwt_access),
 * the value is read from that file. Secrets never need to appear in the environment or image.
 */
function withFileSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const [k, v] of Object.entries(env)) {
    // only keys this service knows about (ignore unrelated *_FILE vars such as PIP_CONFIG_FILE)
    if (k.endsWith('_FILE') && v && (k.slice(0, -5) in schema.shape || k === 'DB_PASSWORD_FILE')) {
      try {
        out[k.slice(0, -5)] = readFileSync(v, 'utf8').trim();
      } catch {
        throw new Error(`Cannot read secret file for ${k.slice(0, -5)}`);
      }
    }
  }
  return out;
}

export function loadConfig(rawEnv: NodeJS.ProcessEnv = process.env): AppConfig {
  // an empty value (e.g. `JWT_ACCESS_SECRET=` in .env, or `${X:-}` in compose) means "use the default"
  const env = withFileSecrets(Object.fromEntries(Object.entries(rawEnv).filter(([, v]) => v !== undefined && v !== '')));
  const production = env.NODE_ENV === 'production';
  for (const [k, v] of Object.entries(DEV_SECRET_DEFAULTS)) {
    if (!env[k]) {
      if (production) throw new Error(`Invalid configuration: ${k} is required in production`);
      env[k] = v;
    }
  }
  if (env.DATABASE_URL?.includes('${DB_PASSWORD}') && env.DB_PASSWORD) env.DATABASE_URL = env.DATABASE_URL.replace('${DB_PASSWORD}', encodeURIComponent(env.DB_PASSWORD));
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${fields}`);
  }
  if (parsed.data.NODE_ENV === 'production' && parsed.data.DEV_EXPOSE_OTP) {
    throw new Error('DEV_EXPOSE_OTP must never be enabled in production');
  }
  if (production && Object.entries(DEV_SECRET_DEFAULTS).some(([k, v]) => (parsed.data as any)[k] === v)) {
    throw new Error('Invalid configuration: development placeholder secrets cannot be used in production');
  }
  // no Redis configured => run jobs inline (same handlers, same idempotency)
  if (!parsed.data.REDIS_URL) parsed.data.QUEUE_INLINE = true;
  return parsed.data;
}

export const config = loadConfig();
