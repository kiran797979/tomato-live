import { getEnv } from './config/env.js';
import { createDatabase } from './infrastructure/db.js';
import { createRedisClient } from './infrastructure/redis.js';
import { buildApp } from './app.js';

async function start(): Promise<void> {
  const env = getEnv();
  const db = createDatabase(env);
  const redis = createRedisClient(env);

  const app = await buildApp({ env, db, redis });

  let isShuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    app.log.info({ signal }, 'Graceful shutdown initiated');

    try {
      await app.close();
      await redis.close();
      await db.close();
      app.log.info('Shutdown complete');
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'Error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    await app.listen({ port: env.PORT, host: env.HOST });
  } catch (err) {
    app.log.error({ err }, 'Failed to start server');
    await redis.close().catch(() => undefined);
    await db.close().catch(() => undefined);
    process.exit(1);
  }
}

void start();
