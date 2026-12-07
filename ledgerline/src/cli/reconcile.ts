// Compare the ledger with the external provider feed and write a report.
//   npm run reconcile
//   npm run reconcile -- --inject-demo-anomalies --from 2026-01-01T00:00:00Z
import { config } from '../config.js';
import { createPool } from '../db.js';
import { reconcile, writeReport } from '../reconcile.js';

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function arg(name: string): string | null {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return null;
  return process.argv[index + 1] ?? null;
}

const pool = createPool(config.databaseUrl, { max: 2 });
try {
  if (flag('inject-demo-anomalies')) {
    await pool.query(`DELETE FROM provider_events WHERE provider_event_id LIKE 'demo_%'`);
    const { rows } = await pool.query<{ id: string; amount_minor: string; currency: string; created_at: Date }>(
      `SELECT id, amount_minor, currency, created_at FROM transfers ORDER BY created_at DESC LIMIT 4`,
    );
    if (rows.length < 4) {
      throw new Error(
        `need at least 4 transfers to inject demo anomalies, found ${rows.length}; run the seed and a few transfers first`,
      );
    }
    const [strong, duplicated, missing, mismatched] = rows as [
      { id: string; amount_minor: string; currency: string; created_at: Date },
      { id: string; amount_minor: string; currency: string; created_at: Date },
      { id: string; amount_minor: string; currency: string; created_at: Date },
      { id: string; amount_minor: string; currency: string; created_at: Date },
    ];
    const insert = `INSERT INTO provider_events (provider_event_id, transfer_id, amount_minor, currency, occurred_at)
                    VALUES ($1, $2, $3, $4, $5)`;
    // The same provider event id delivered twice for one transfer: the classic
    // at-least-once delivery failure. Counted as duplicated.
    await pool.query(insert, ['demo_evt_strong', strong.id, strong.amount_minor, strong.currency, strong.created_at]);
    await pool.query(insert, ['demo_evt_strong', strong.id, strong.amount_minor, strong.currency, strong.created_at]);
    // Two distinct provider messages for one transfer: duplicated.
    await pool.query(insert, ['demo_evt_dup_1', duplicated.id, duplicated.amount_minor, duplicated.currency, duplicated.created_at]);
    await pool.query(insert, ['demo_evt_dup_2', duplicated.id, duplicated.amount_minor, duplicated.currency, duplicated.created_at]);
    // `missing` gets no provider event at all: missing_in_feed.
    // One provider event that under-reports the amount: amount_mismatch.
    await pool.query(insert, [
      'demo_evt_mismatch',
      mismatched.id,
      (BigInt(mismatched.amount_minor) - 1n).toString(),
      mismatched.currency,
      mismatched.created_at,
    ]);
    // A provider event with no counterpart in the ledger: missing_in_ledger.
    await pool.query(insert, [
      'demo_evt_orphan',
      null,
      '4242',
      'USD',
      new Date().toISOString(),
    ]);
    console.error(
      `injected demo anomalies: duplicated=${duplicated.id.slice(0, 8)} repeated_id=${strong.id.slice(0, 8)} missing=${missing.id.slice(0, 8)} mismatch=${mismatched.id.slice(0, 8)}`,
    );
  }

  const report = await reconcile(pool, { from: arg('from'), to: arg('to') });
  const paths = await writeReport(report);
  const t = report.totals;
  console.log('Reconciliation summary');
  console.log(`  ledger transfers        ${t.ledger_transfers}`);
  console.log(`  provider feed events    ${t.provider_events}`);
  console.log(`  matched                 ${t.matched}`);
  console.log(`  missing from feed       ${t.missing_in_feed}`);
  console.log(`  missing from ledger     ${t.missing_in_ledger}`);
  console.log(`  amount mismatches       ${t.amount_mismatch}`);
  console.log(`  duplicated transfers    ${t.duplicated}`);
  console.log(`  repeated event ids      ${t.duplicate_provider_event_ids}`);
  console.log(`  ledger total (minor)    ${t.ledger_total_minor}`);
  console.log(`  provider total (minor)  ${t.provider_total_minor}`);
  console.log(`  difference (minor)      ${t.difference_minor}`);
  console.log(`  result                  ${report.ok ? 'balanced' : 'discrepancies found'}`);
  console.log(`  report json             ${paths.jsonPath}`);
  console.log(`  report markdown         ${paths.markdownPath}`);
  if (!report.ok) process.exitCode = 3;
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
