import { pool } from '../../db/pool.js';
import { enqueue, type JobName } from '../../lib/queue.js';

/** Dead-letter record. Recovery is a controlled, audited requeue by an authorised operator. */
export async function recordFailedJob(queue: string, jobId: string, payload: unknown, err: Error, attempts: number) {
  await pool.query(
    `INSERT INTO failed_jobs(queue, job_name, job_id, payload, error, attempts)
     VALUES ('fincore-jobs', $1, $2, $3, $4, $5)
     ON CONFLICT (queue, job_id) DO UPDATE SET error = EXCLUDED.error, attempts = EXCLUDED.attempts, status = 'dead', failed_at = now()`,
    [queue, jobId, payload, String(err.message).slice(0, 500), attempts],
  );
}

export async function requeueFailedJob(id: string): Promise<{ jobId: string }> {
  const { rows } = await pool.query(`SELECT * FROM failed_jobs WHERE id = $1 AND status = 'dead'`, [id]);
  if (!rows[0]) throw Object.assign(new Error('not found'), { notFound: true });
  const j = rows[0];
  await pool.query(`UPDATE failed_jobs SET status = 'requeued' WHERE id = $1`, [id]);
  // new jobId suffix so BullMQ does not dedupe against the failed attempt; handler is idempotent
  await enqueue(j.job_name as JobName, j.payload, `${j.job_id}:retry:${Date.now()}`);
  return { jobId: j.job_id };
}
