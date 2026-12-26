import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getEnv } from '../src/config/env.js';
import { createDatabase } from '../src/infrastructure/db.js';
import { runMigrations } from '../src/infrastructure/migrate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../migrations');

async function main(): Promise<void> {
  const env = getEnv();
  const db = createDatabase(env);

  try {
    const applied = await runMigrations(db, migrationsDir);
    if (applied.length === 0) {
      console.log('No pending migrations.');
    } else {
      console.log(`Applied migrations: ${applied.join(', ')}`);
    }
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
