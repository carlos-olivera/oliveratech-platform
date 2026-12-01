import { createPool, migrate } from '../adapters/postgres/db.js';
import { parseBoolEnv } from '../config/env.js';
import { print, runCli } from './common.js';

runCli(async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  // Same boolean semantics as the app config ('true'/'1').
  const pool = createPool({ connectionString: url, ssl: parseBoolEnv(process.env.DATABASE_SSL) });
  try {
    const applied = await migrate(pool);
    print(applied.length ? { applied } : 'No pending migrations');
  } finally {
    await pool.end();
  }
});
