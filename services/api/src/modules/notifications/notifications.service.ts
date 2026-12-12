import { randomUUID } from 'node:crypto';
import { pool, type Db } from '../../db/pool.js';
import { enqueue, registerHandler } from '../../lib/queue.js';
import { logger } from '../../lib/logger.js';

/**
 * Email/SMS sandbox. SIMULATED: messages are "delivered" to a sandbox outbox (table + log line),
 * never to real recipients. A real provider (e.g. SendGrid/Twilio test credentials) plugs in behind
 * SandboxTransport with the same interface.
 */
export interface Transport {
  send(channel: 'email' | 'sms', to: string, template: string, payload: Record<string, unknown>): Promise<string>;
}

export const sandboxTransport: Transport = {
  async send(channel, _to, template) {
    const id = `sbx_${channel}_${randomUUID().slice(0, 8)}`;
    logger.info({ channel, template, providerMsgId: id }, 'sandbox notification delivered');
    return id;
  },
};

let transport: Transport = sandboxTransport;
export const setTransport = (t: Transport) => (transport = t);

/** Queue a notification once per dedupeKey (duplicate events never send twice). */
export async function notify(db: Db, userId: string, channel: 'email' | 'sms', template: string, payload: Record<string, unknown>, dedupeKey: string) {
  const r = await db.query(
    `INSERT INTO notifications(user_id, channel, template, payload, dedupe_key) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
    [userId, channel, template, payload, dedupeKey],
  );
  return r.rows[0]?.id as string | undefined;
}

/** Called after commit so the job never references uncommitted rows. */
export async function dispatchNotification(id: string) {
  await enqueue('send-notification', { notificationId: id }, `notif:${id}`);
}

registerHandler('send-notification', async ({ notificationId }) => {
  const { rows } = await pool.query(
    `SELECT n.*, u.email FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.id = $1`,
    [notificationId],
  );
  const n = rows[0];
  if (!n || n.status === 'sent') return; // idempotent
  await pool.query('UPDATE notifications SET attempts = attempts + 1 WHERE id = $1', [n.id]);
  const msgId = await transport.send(n.channel, n.email, n.template, n.payload);
  await pool.query(`UPDATE notifications SET status='sent', provider_msg_id=$2, sent_at=now() WHERE id=$1 AND status <> 'sent'`, [n.id, msgId]);
});
