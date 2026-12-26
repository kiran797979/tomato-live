import fs from 'node:fs/promises';
import path from 'node:path';
import type { Database } from './db.js';

// Arbitrary stable 64-bit key for serializing concurrent migration runs across instances.
const MIGRATION_ADVISORY_LOCK_KEY = '748291046519203847';

export async function runMigrations(db: Database, migrationsDir: string): Promise<string[]> {
  const entries = await fs.readdir(migrationsDir, { withFileTypes: true });
  const sqlFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();

  const fileContents = new Map<string, string>();
  for (const filename of sqlFiles) {
    const fullPath = path.join(migrationsDir, filename);
    fileContents.set(filename, await fs.readFile(fullPath, 'utf8'));
  }

  // Hold an advisory transaction lock on a single pooled connection so table creation,
  // version checks, and DDL execution are fully serialized across concurrent startups.
  return db.withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [MIGRATION_ADVISORY_LOCK_KEY]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const appliedResult = await client.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations ORDER BY filename ASC',
    );
    const appliedSet = new Set(appliedResult.rows.map((r) => r.filename));

    const newlyApplied: string[] = [];

    for (const filename of sqlFiles) {
      if (appliedSet.has(filename)) {
        continue;
      }

      const sql = fileContents.get(filename)!;
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
      newlyApplied.push(filename);
    }

    return newlyApplied;
  });
}
