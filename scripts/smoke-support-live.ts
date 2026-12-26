import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from '../src/config/env.js';
import { createDatabase } from '../src/infrastructure/db.js';
import { createRedisClient } from '../src/infrastructure/redis.js';
import { runMigrations } from '../src/infrastructure/migrate.js';
import { buildApp } from '../src/app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '../migrations');

async function main(): Promise<void> {
  const env = parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    DATABASE_URL:
      process.env.TEST_DATABASE_URL ||
      'postgres://tomato:tomato_dev_password@127.0.0.1:5432/tomato_live_test',
    REDIS_URL: process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/2',
    ENABLE_EVAL_ACTORS: 'true',
    AI_MODEL: '~z-ai/glm-latest:free',
    AI_FALLBACK_MODEL: 'openrouter/free',
  });

  const db = createDatabase(env);
  const redis = createRedisClient(env);
  await runMigrations(db, MIGRATIONS_DIR);
  await redis.ping();
  await redis.client.flushdb();
  await db.query(`
    TRUNCATE TABLE
      audit_events, dispatch_jobs, order_assignments, dispatch_offers,
      payments, orders, riders, restaurants, actors
    RESTART IDENTITY CASCADE;
  `);

  const app = await buildApp({ env, db, redis });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  if (!addr || typeof addr === 'string') throw new Error('Invalid address');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Create real evaluation actors
    const actorsRes = await fetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 17.385, lng: 78.4867 },
        rider_capacity: 2,
      }),
    });
    const actors = (await actorsRes.json()) as {
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];

    // 2. Create real order via API
    const ordRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${customer.token}`,
        'idempotency-key': `live-support-${Date.now()}`,
      },
      body: JSON.stringify({
        restaurant_id: restaurant.id,
        items: [{ name: 'Biryani', quantity: 1, price: 250 }],
        total: 250,
        delivery_location: { lat: 17.395, lng: 78.495 },
      }),
    });
    const order = (await ordRes.json()) as { id: string; status: string; total: number };

    // 3. Call POST /api/support/ask with customer JWT
    const supRes = await fetch(`${baseUrl}/api/support/ask`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${customer.token}`,
      },
      body: JSON.stringify({
        order_id: order.id,
        question: 'Where is my order and why is it late?',
      }),
    });
    const supportBody = await supRes.json();

    console.log('=== Live End-to-End AI Support Smoke Test ===');
    console.log('Configured AI_MODEL:', env.AI_MODEL);
    console.log('Configured AI_FALLBACK_MODEL:', env.AI_FALLBACK_MODEL);
    console.log('Real Order DB Record:', JSON.stringify(order));
    console.log('HTTP Status:', supRes.status);
    console.log('Support Response:', JSON.stringify(supportBody, null, 2));
  } finally {
    await app.close();
    await redis.close();
    await db.close();
  }
}

main().catch((err) => {
  console.error('Live support smoke test failed:', err);
  process.exit(1);
});
