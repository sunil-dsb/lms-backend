import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import config from '../config/env.ts';
import * as schema from './schema/index.ts';

// config/env.ts validates DATABASE_URL at startup.
const url = config.databaseUrl;
const isProd = config.env === 'production';

// ---------------------------------------------------------------------------
// Postgres connection pool
// ---------------------------------------------------------------------------
// Tuned for a single-process dev/staging server. For multi-process or higher
// traffic, raise `max` per process and/or run multiple processes behind a
// load balancer.
//
// All timeouts are in seconds — that's what the postgres.js driver expects.
// ---------------------------------------------------------------------------
export const sql = postgres(url, {
  max: isProd ? 20 : 10, // total connections per process
  idle_timeout: 300, // keep connections alive for 5 min (prevents 15s cold connects)
  connect_timeout: 30, // fail connect() if it takes longer (s) - Neon can take 20s to wake up
  max_lifetime: 60 * 30, // recycle connections every 30 min (s) — avoids stale TCP
  ssl: 'require', // Neon requires SSL
  prepare: false, // disable server-side prepared statements (PgBouncer compat)
});

export const db = drizzle(sql, { schema });
export type Db = typeof db;
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Graceful pool shutdown. Called from SIGTERM/SIGINT handlers so in-flight
 * queries finish before the process exits.
 */
export async function closeDb(): Promise<void> {
  await sql.end({ timeout: 5 });
}
