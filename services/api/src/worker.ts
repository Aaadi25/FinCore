import { Worker } from 'bullmq';
import { config } from './config/index.js';
import { logger } from './lib/logger.js';
import { pool } from './db/pool.js';
import { getHandler, QUEUE_NAME, queueDepth, defaultJobOptions, type JobName } from './lib/queue.js';
import { queueDepthGauge } from './lib/metrics.js';
import { recordFailedJob } from './modules/ops/failedJobs.js';
import './modules/notifications/notifications.service.js';
import './modules/risk/risk.service.js';
import './modules/payments/payments.service.js';

/**
 * Background worker. Handlers are idempotent; BullMQ retries with exponential backoff.
 * After the final attempt the job is written to failed_jobs (dead letter) for controlled recovery.
 * Also sweeps provider_events stuck in 'received' (e.g. Redis was down at ingest time).
 */
if (!config.REDIS_URL) {
  // Redis is optional: without it the api runs every job inline, so there is nothing for a worker to do.
  logger.warn('REDIS_URL not set: jobs run inline inside the api; worker exiting');
  process.exit(0);
}
const url = new URL(config.REDIS_URL!);
const connection = { host: url.hostname, port: Number(url.port || 6379), password: url.password || undefined };

const worker = new Worker(
  QUEUE_NAME,
  async (job) => {
    const h = getHandler(job.name as JobName);
    if (!h) throw new Error(`no handler for ${job.name}`);
    await h(job.data);
  },
  { connection, concurrency: 8 },
);

worker.on('failed', async (job, err) => {
  if (!job) return;
  logger.warn({ jobId: job.id, name: job.name, attempt: job.attemptsMade, err: err.message }, 'job failed');
  if (job.attemptsMade >= (job.opts.attempts ?? defaultJobOptions.attempts ?? 1)) {
    await recordFailedJob(job.name, String(job.id), job.data, err, job.attemptsMade).catch((e) => logger.error({ e }, 'could not record failed job'));
  }
});
worker.on('completed', (job) => logger.debug({ jobId: job.id, name: job.name }, 'job completed'));

const sweep = setInterval(async () => {
  try {
    const { rows } = await pool.query(`SELECT id FROM provider_events WHERE status = 'received' AND received_at < now() - interval '1 minute' LIMIT 100`);
    const h = getHandler('process-provider-event');
    for (const r of rows) await h?.({ eventRowId: r.id }).catch((e) => logger.warn({ e: e.message, id: r.id }, 'sweep processing failed'));
    const d = await queueDepth();
    for (const [state, n] of Object.entries(d)) queueDepthGauge.set({ state }, n);
  } catch (e) {
    logger.warn({ e }, 'sweep failed');
  }
}, 30_000);

logger.info('fincore-worker started');

async function shutdown() {
  clearInterval(sweep);
  await worker.close(); // waits for active jobs to finish
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
