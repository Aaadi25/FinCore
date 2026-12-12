import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { pinoHttp } from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import YAML from 'yaml';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from './config/index.js';
import { logger } from './lib/logger.js';
import { requestId } from './middleware/requestId.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { asyncH } from './lib/http.js';
import { httpDuration, registry, webhooksTotal } from './lib/metrics.js';
import { pool } from './db/pool.js';
import { v1 } from './routes/v1.js';
import { ops } from './routes/ops.js';
import { ai } from './routes/ai.js';
import { internal } from './routes/internal.js';
import { ingestWebhook } from './modules/payments/payments.service.js';
// register job handlers
import './modules/notifications/notifications.service.js';
import './modules/risk/risk.service.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // behind Caddy reverse proxy
  app.use(requestId);
  app.use(pinoHttp({ logger, genReqId: (_req, res) => res.locals.requestId, customProps: (_req, res) => ({ requestId: res.locals.requestId }), autoLogging: { ignore: (req) => req.url === '/health/live' } }));
  app.use(helmet());
  app.use(cors({ origin: config.CORS_ORIGINS.split(','), credentials: false, exposedHeaders: ['X-Request-Id', 'Idempotent-Replayed'] }));
  app.use((req, res, next) => {
    const end = httpDuration.startTimer({ method: req.method });
    res.on('finish', () => end({ route: req.route?.path ?? req.baseUrl ?? 'unmatched', status: String(res.statusCode) }));
    next();
  });

  // Webhooks need the RAW body for signature verification -> mounted before express.json()
  app.post('/v1/webhooks/simpay', express.text({ type: '*/*', limit: '256kb' }), asyncH(async (req, res) => {
    try {
      const r = await ingestWebhook(typeof req.body === 'string' ? req.body : '', req.header('simpay-signature'));
      webhooksTotal.inc({ result: r.duplicate ? 'duplicate' : 'accepted' });
      res.status(200).json({ data: r, requestId: res.locals.requestId });
    } catch (e) {
      webhooksTotal.inc({ result: 'rejected' });
      throw e;
    }
  }));

  app.use(express.json({ limit: '100kb' }));

  // ---- health / readiness / metrics
  app.get('/health/live', (_req, res) => res.json({ status: 'ok' }));
  app.get('/health/ready', asyncH(async (_req, res) => {
    const checks: Record<string, string> = {};
    try {
      await pool.query('SELECT 1');
      checks.database = 'ok';
    } catch {
      checks.database = 'down';
    }
    const ready = checks.database === 'ok';
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready', checks });
  }));
  app.get('/metrics', asyncH(async (req, res) => {
    if (config.NODE_ENV === 'production' && req.header('authorization') !== `Bearer ${config.INTERNAL_SERVICE_TOKEN}`) {
      res.status(404).end();
      return;
    }
    res.setHeader('content-type', registry.contentType);
    res.send(await registry.metrics());
  }));

  // ---- API docs
  const specPath = process.env.OPENAPI_PATH ?? resolve(process.cwd(), '../../docs/openapi.yaml');
  if (existsSync(specPath)) {
    const spec = YAML.parse(readFileSync(specPath, 'utf8'));
    app.get('/openapi.json', (_req, res) => res.json(spec));
    app.use('/docs', swaggerUi.serve, swaggerUi.setup(spec));
  }

  app.use('/internal/v1', internal);
  app.use('/v1', v1);
  app.use('/v1/ops', ops);
  app.use('/v1/ai', ai);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
