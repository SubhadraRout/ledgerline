import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

// Load .env / .env.local when present. .env.example documents every key.
export function loadEnvFiles(cwd = process.cwd()): void {
  for (const file of ['.env.local', '.env']) {
    const path = resolve(cwd, file);
    if (existsSync(path)) {
      try {
        process.loadEnvFile(path);
      } catch {
        // A malformed dotenv file must not stop the process from starting with
        // real environment variables supplied by the platform.
      }
    }
  }
}

loadEnvFiles();

function int(name: string, fallback: number, min = 0): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer >= ${min}, received ${raw}`);
  }
  return value;
}

export interface AppConfig {
  port: number;
  host: string;
  logLevel: string;
  databaseUrl: string;
  idempotencyTtlHours: number;
  webhookUrl: string;
  webhookSecret: string;
  webhookTimeoutMs: number;
  webhookBaseDelayMs: number;
  webhookMaxAttempts: number;
  outboxBatchSize: number;
  serializationMaxRetries: number;
}

export const config: AppConfig = {
  port: int('PORT', 3000, 1),
  host: process.env.HOST ?? '0.0.0.0',
  logLevel: process.env.LOG_LEVEL ?? 'info',
  databaseUrl:
    process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/ledgerline',
  idempotencyTtlHours: int('IDEMPOTENCY_TTL_HOURS', 24, 0),
  webhookUrl: process.env.WEBHOOK_URL ?? 'http://127.0.0.1:4000/webhooks/ledgerline',
  webhookSecret: process.env.WEBHOOK_SECRET ?? 'whsec_dev_only_do_not_use_in_production',
  webhookTimeoutMs: int('WEBHOOK_TIMEOUT_MS', 2000, 1),
  webhookBaseDelayMs: int('WEBHOOK_BASE_DELAY_MS', 250, 1),
  webhookMaxAttempts: int('WEBHOOK_MAX_ATTEMPTS', 8, 1),
  outboxBatchSize: int('OUTBOX_BATCH_SIZE', 20, 1),
  serializationMaxRetries: int('SERIALIZATION_MAX_RETRIES', 8, 0),
};

export function testDatabaseUrl(): string {
  return process.env.TEST_DATABASE_URL ?? config.databaseUrl;
}
