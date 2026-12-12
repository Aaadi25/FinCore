import { createHash } from 'node:crypto';
import type { Db } from '../../db/pool.js';

/** Canonical JSON (sorted keys) so hashes survive jsonb key reordering. */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
}

export interface AuditEntry {
  tenantId?: string | null;
  actorId?: string | null;
  actorRole?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  requestId?: string | null;
  ip?: string | null;
  metadata?: Record<string, unknown>;
}

/**
 * Append-only, hash-chained audit log. A transaction-scoped advisory lock serialises chain writes
 * (per database) so prev_hash is never forked. Trade-off documented in docs/ARCHITECTURE.md.
 * Never put secrets, OTPs or full card/bank data into metadata.
 */
export async function audit(db: Db, e: AuditEntry): Promise<void> {
  await db.query('SELECT pg_advisory_xact_lock(727100)');
  const prev = await db.query('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1');
  const prevHash: string | null = prev.rows[0]?.hash ?? null;
  const createdAt = new Date().toISOString();
  const body = canonical([prevHash, e.tenantId ?? null, e.actorId ?? null, e.action, e.resourceType, e.resourceId ?? null, e.metadata ?? {}, createdAt]);
  const hash = createHash('sha256').update(body).digest('hex');
  await db.query(
    `INSERT INTO audit_log(tenant_id, actor_id, actor_role, action, resource_type, resource_id, request_id, ip, metadata, prev_hash, hash, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [e.tenantId ?? null, e.actorId ?? null, e.actorRole ?? null, e.action, e.resourceType, e.resourceId ?? null,
     e.requestId ?? null, e.ip ?? null, e.metadata ?? {}, prevHash, hash, createdAt],
  );
}

/** Recompute the chain; returns the first broken row id or null. */
export async function verifyAuditChain(db: Db): Promise<{ ok: boolean; checked: number; brokenAt: string | null }> {
  const { rows } = await db.query(
    `SELECT id, tenant_id, actor_id, action, resource_type, resource_id, metadata, prev_hash, hash, created_at FROM audit_log ORDER BY id`,
  );
  let prev: string | null = null;
  for (const r of rows) {
    const body = canonical([prev, r.tenant_id, r.actor_id, r.action, r.resource_type, r.resource_id, r.metadata, new Date(r.created_at).toISOString()]);
    const h = createHash('sha256').update(body).digest('hex');
    if (r.prev_hash !== prev || r.hash !== h) return { ok: false, checked: rows.length, brokenAt: String(r.id) };
    prev = r.hash;
  }
  return { ok: true, checked: rows.length, brokenAt: null };
}
