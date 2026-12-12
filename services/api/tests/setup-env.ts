import { fileURLToPath } from 'node:url';

// Deterministic test configuration (no real secrets; these are test-only placeholder values)
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgres://fincore:fincore@localhost:55432/fincore_test'; // docker-compose.test.yml testdb
process.env.TEST_DATABASE_URL ??= process.env.DATABASE_URL;
process.env.JWT_ACCESS_SECRET = 'test-access-secret-0123456789abcdef0123';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-0123456789abcdef012';
process.env.WEBHOOK_SECRET_SIMPAY = 'whsec_test_0123456789abcdef';
process.env.INTERNAL_SERVICE_TOKEN = 'internal-test-token-0123456789';
process.env.DEV_EXPOSE_OTP = 'true';
process.env.QUEUE_INLINE = 'true';
process.env.AI_ENABLED = 'true';
process.env.LLM_PROVIDER = 'mock';
process.env.TRANSFER_CONFIRM_THRESHOLD = '1000.00';
process.env.TRANSFER_DAILY_LIMIT = '10000.00';
process.env.TRANSFER_FEE_FIXED = '0.25';
process.env.TRANSFER_FEE_BPS = '50';
process.env.PROMPTS_DIR ??= fileURLToPath(new URL('../prompts', import.meta.url));
process.env.OPENAPI_PATH ??= fileURLToPath(new URL('../openapi.yaml', import.meta.url));
