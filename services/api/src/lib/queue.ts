import { Queue, type JobsOptions } from 'bullmq';
import { config } from '../config/index.js';
import { logger } from './logger.js';

/**
 * Job abstraction over BullMQ. Every job has a deterministic jobId so enqueuing the same business
 * event twice is a no-op (BullMQ dedupes by jobId), and every handler is itself idempotent.
 * QUEUE_INLINE=true (tests) runs handlers synchronously so behaviour is deterministic.
 */
export type JobName = 'process-provider-event' | 'send-notification' | 'risk-score-transfer';
type Handler = (data: any) => Promise<void>;

const handlers = new Map<JobName, Handler>();
export function registerHandler(name: JobName, h: Handler) {
  handlers.set(name, h);
}
export function getHandler(name: JobName) {
  return handlers.get(name);
}

export const QUEUE_NAME = 'fincore-jobs';
let queue: Queue | null = null;
function getQueue() {
  if (!queue) {
    const url = new URL(config.REDIS_URL!);
    queue = new Queue(QUEUE_NAME, {
      connection: { host: url.hostname, port: Number(url.port || 6379), password: url.password || undefined },
    });
  }
  return queue;
}

export const defaultJobOptions: JobsOptions = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 1000 },
  removeOnComplete: 1000,
  removeOnFail: false,
};

export async function enqueue(name: JobName, data: Record<string, unknown>, jobId: string): Promise<void> {
  if (config.QUEUE_INLINE) {
    const h = handlers.get(name);
    if (!h) throw new Error(`No handler for ${name}`);
    try {
      await h(data);
    } catch (err) {
      // inline mode mirrors worker semantics: failure is recorded, caller is not failed
      logger.warn({ err, name, jobId }, 'inline job failed');
      const { recordFailedJob } = await import('../modules/ops/failedJobs.js');
      await recordFailedJob(name, jobId, data, err as Error, 1);
    }
    return;
  }
  await getQueue().add(name, data, { ...defaultJobOptions, jobId });
}

export async function queueDepth(): Promise<Record<string, number>> {
  if (config.QUEUE_INLINE) return { waiting: 0, active: 0, delayed: 0, failed: 0 };
  return getQueue().getJobCounts('waiting', 'active', 'delayed', 'failed');
}

export async function closeQueue() {
  await queue?.close();
}
