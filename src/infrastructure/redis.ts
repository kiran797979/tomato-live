import { Redis } from 'ioredis';
import type { Env } from '../config/env.js';

export interface RedisClientWrapper {
  client: Redis;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export function createRedisClient(env: Env): RedisClientWrapper {
  const client = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: true,
  });

  return {
    client,
    async ping(): Promise<boolean> {
      if (client.status === 'wait') {
        await client.connect();
      }
      const res = await client.ping();
      return res === 'PONG';
    },
    async close(): Promise<void> {
      if (client.status !== 'end') {
        await client.quit();
      }
    },
  };
}
