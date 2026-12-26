import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getEnv } from './config/env.js';
import { createDatabase } from './infrastructure/db.js';
import { createRedisClient } from './infrastructure/redis.js';
import { runMigrations } from './infrastructure/migrate.js';
import { DispatchWorker } from './modules/dispatch/worker.js';
import { buildApp } from './app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../migrations');

async function startCombined(): Promise<void> {
  const env = getEnv();
  const db = createDatabase(env);
  const redis = createRedisClient(env);

  if (env.RUN_MIGRATIONS_ON_STARTUP) {
    const applied = await runMigrations(db, migrationsDir);
    console.log(
      applied.length > 0
        ? `Applied migrations on startup: ${applied.join(', ')}`
        : 'No pending migrations on startup.',
    );
  }

  const app = await buildApp({ env, db, redis });
  const worker = env.START_EMBEDDED_WORKER
    ? new DispatchWorker(env, db, redis, {
        workerId: `embedded_${process.pid}`,
        pollIntervalMs: env.DISPATCH_POLL_INTERVAL_MS,
      })
    : null;

  let isShuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    app.log.info({ signal }, 'Graceful combined shutdown initiated');

    try {
      await worker?.stop();
      await app.close();
      await redis.close();
      await db.close();
      app.log.info('Combined shutdown complete');
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'Error during combined shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    await app.listen({ port: env.PORT, host: env.HOST });
    if (worker) {
      worker.start();
      app.log.info({ workerId: worker.workerId }, 'Embedded dispatch worker started');
    } else {
      app.log.info('Embedded dispatch worker disabled via START_EMBEDDED_WORKER=false');
    }
  } catch (err) {
    app.log.error({ err }, 'Failed to start combined server');
    await worker?.stop().catch(() => undefined);
    await redis.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    process.exit(1);
  }
}

void startCombined();
