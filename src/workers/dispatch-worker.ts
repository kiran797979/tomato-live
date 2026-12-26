import { getEnv } from '../config/env.js';
import { createDatabase } from '../infrastructure/db.js';
import { createRedisClient } from '../infrastructure/redis.js';
import { DispatchWorker } from '../modules/dispatch/worker.js';

async function main(): Promise<void> {
  const env = getEnv();
  const db = createDatabase(env);
  const redis = createRedisClient(env);

  await db.ping();
  await redis.ping();

  const worker = new DispatchWorker(env, db, redis);
  worker.start();
  console.log(`Dispatch worker ${worker.workerId} started.`);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Dispatch worker shutting down (${signal})...`);

    await worker.stop();
    await redis.close();
    await db.close();
    console.log('Dispatch worker stopped cleanly.');
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Fatal dispatch worker error:', err);
  process.exit(1);
});
