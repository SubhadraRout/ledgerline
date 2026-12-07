import { buildApp } from './app.js';
import { config } from './config.js';
import { createPool } from './db.js';

const pool = createPool(config.databaseUrl);
const app = buildApp({ pool, logger: true });

// Track handlers so shutdown drains in-flight requests before the pool closes.
// Without this, a SIGTERM during traffic aborts transfers that had already
// begun inside PostgreSQL.
let inFlight = 0;
app.addHook('onRequest', async () => {
  inFlight += 1;
});
app.addHook('onResponse', async () => {
  inFlight = Math.max(0, inFlight - 1);
});
app.addHook('onError', async () => {
  inFlight = Math.max(0, inFlight - 1);
});

async function drain(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (inFlight > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal, inFlight }, 'shutting down: draining in-flight requests');
  try {
    await app.close();
    await drain(10_000);
    await pool.end();
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await app.listen({ port: config.port, host: config.host });
  app.log.info(
    { port: config.port, host: config.host },
    'Ledgerline API listening. Apply migrations with `npm run db:migrate`.',
  );
} catch (error) {
  app.log.error({ err: error }, 'failed to start');
  process.exit(1);
}
