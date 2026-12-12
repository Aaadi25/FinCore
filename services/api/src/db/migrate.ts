import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

/** DATABASE_URL with the ${DB_PASSWORD} placeholder filled from DB_PASSWORD or DB_PASSWORD_FILE (Docker secret). */
export function resolveDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.DATABASE_URL ?? '';
  if (!url.includes('${DB_PASSWORD}')) return url;
  const pw = env.DB_PASSWORD ?? (env.DB_PASSWORD_FILE ? readFileSync(env.DB_PASSWORD_FILE, 'utf8').trim() : '');
  return url.replace('${DB_PASSWORD}', encodeURIComponent(pw));
}

/**
 * Minimal forward-only migration runner. Each file runs in its own transaction and is recorded
 * with a checksum; editing an applied migration is detected and refused (migration discipline).
 */
const here = dirname(fileURLToPath(import.meta.url));
const dir = process.env.MIGRATIONS_DIR ?? join(here, '..', '..', 'migrations');

function secretFromEnv(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env[name]) return env[name];
  const f = env[`${name}_FILE`];
  return f ? readFileSync(f, 'utf8').trim() || undefined : undefined;
}

/**
 * Least-privilege runtime logins (roles from 003/005). Only when a password is supplied
 * (APP_DB_PASSWORD / ANALYTICS_DB_PASSWORD or their *_FILE Docker secrets); otherwise roles stay NOLOGIN.
 */
async function enableRuntimeLogins(client: pg.Client) {
  for (const [role, env] of [['fincore_app', 'APP_DB_PASSWORD'], ['fincore_analytics', 'ANALYTICS_DB_PASSWORD']] as const) {
    const pw = secretFromEnv(env);
    if (pw) await client.query(`ALTER ROLE ${role} LOGIN PASSWORD ${client.escapeLiteral(pw)}`);
  }
}

export async function migrate(databaseUrl = resolveDatabaseUrl()): Promise<string[]> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    await client.query('SELECT pg_advisory_lock(727001)');
    const done = new Map<string, string>(
      (await client.query('SELECT name, checksum FROM schema_migrations')).rows.map((r) => [r.name, r.checksum]),
    );
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      const sql = readFileSync(join(dir, file), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      if (done.has(file)) {
        if (done.get(file) !== checksum) throw new Error(`Migration ${file} was modified after being applied`);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations(name, checksum) VALUES ($1,$2)', [file, checksum]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${(e as Error).message}`, { cause: e });
      }
    }
    await enableRuntimeLogins(client);
  } finally {
    await client.query('SELECT pg_advisory_unlock(727001)').catch(() => undefined);
    await client.end();
  }
  return applied;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  migrate()
    .then((a) => {
      console.log(a.length ? `Applied: ${a.join(', ')}` : 'Database up to date');
      process.exit(0);
    })
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
