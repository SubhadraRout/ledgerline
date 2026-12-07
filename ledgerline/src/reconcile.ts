import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface ReconciliationTotals {
  ledger_transfers: number;
  provider_events: number;
  matched: number;
  missing_in_feed: number;
  missing_in_ledger: number;
  amount_mismatch: number;
  duplicated: number;
  duplicate_provider_event_ids: number;
  ledger_total_minor: number;
  provider_total_minor: number;
  difference_minor: number;
}

export interface ReconciliationReport {
  generated_at: string;
  window: { from: string | null; to: string | null };
  totals: ReconciliationTotals;
  currency_totals: Record<string, { ledger_minor: number; provider_minor: number; difference_minor: number }>;
  details: {
    missing_in_feed: { transfer_id: string; amount_minor: number; currency: string; created_at: string }[];
    missing_in_ledger: {
      provider_event_id: string;
      transfer_id: string | null;
      amount_minor: number;
      currency: string;
      occurred_at: string;
    }[];
    amount_mismatch: {
      transfer_id: string;
      ledger_minor: number;
      provider_minor: number;
      currency: string;
    }[];
    duplicated: { transfer_id: string; provider_event_ids: string[] }[];
    duplicate_provider_event_ids: { provider_event_id: string; occurrences: number }[];
  };
  ok: boolean;
}

export interface ReconcileOptions {
  from?: string | null;
  to?: string | null;
}

/**
 * Compare the ledger (transfers) against the external provider feed
 * (provider_events) and classify every discrepancy.
 */
export async function reconcile(
  client: pg.Pool | pg.PoolClient,
  options: ReconcileOptions = {},
): Promise<ReconciliationReport> {
  const from = options.from ?? null;
  const to = options.to ?? null;
  const params = [from, to];

  const { rows: transfers } = await client.query<{
    id: string;
    amount_minor: string;
    currency: string;
    created_at: Date;
  }>(
    `SELECT id, amount_minor, currency, created_at
       FROM transfers
      WHERE ($1::timestamptz IS NULL OR created_at >= $1::timestamptz)
        AND ($2::timestamptz IS NULL OR created_at < $2::timestamptz)
      ORDER BY created_at, id`,
    params,
  );

  const { rows: providerRows } = await client.query<{
    provider_event_id: string;
    transfer_id: string | null;
    amount_minor: string;
    currency: string;
    occurred_at: Date;
  }>(
    `SELECT provider_event_id, transfer_id, amount_minor, currency, occurred_at
       FROM provider_events
      WHERE ($1::timestamptz IS NULL OR occurred_at >= $1::timestamptz)
        AND ($2::timestamptz IS NULL OR occurred_at < $2::timestamptz)
      ORDER BY id`,
    params,
  );

  const ledgerById = new Map(transfers.map((transfer) => [transfer.id, transfer]));
  const providerByTransfer = new Map<string, typeof providerRows>();
  const duplicateProviderIds = new Map<string, number>();

  for (const event of providerRows) {
    duplicateProviderIds.set(event.provider_event_id, (duplicateProviderIds.get(event.provider_event_id) ?? 0) + 1);
    if (!event.transfer_id) continue;
    const list = providerByTransfer.get(event.transfer_id) ?? [];
    list.push(event);
    providerByTransfer.set(event.transfer_id, list);
  }

  const details: ReconciliationReport['details'] = {
    missing_in_feed: [],
    missing_in_ledger: [],
    amount_mismatch: [],
    duplicated: [],
    duplicate_provider_event_ids: [],
  };

  let matched = 0;
  let missingInFeed = 0;
  let amountMismatch = 0;
  let duplicated = 0;

  for (const transfer of transfers) {
    const providerEvents = providerByTransfer.get(transfer.id) ?? [];
    if (providerEvents.length === 0) {
      missingInFeed += 1;
      details.missing_in_feed.push({
        transfer_id: transfer.id,
        amount_minor: Number(transfer.amount_minor),
        currency: transfer.currency.trim(),
        created_at: transfer.created_at.toISOString(),
      });
      continue;
    }
    if (providerEvents.length > 1) {
      duplicated += 1;
      details.duplicated.push({
        transfer_id: transfer.id,
        provider_event_ids: providerEvents.map((event) => event.provider_event_id),
      });
      continue;
    }

    const event = providerEvents[0]!;
    const ledgerAmount = BigInt(transfer.amount_minor);
    const providerAmount = BigInt(event.amount_minor);
    if (ledgerAmount !== providerAmount || transfer.currency.trim() !== event.currency.trim()) {
      amountMismatch += 1;
      details.amount_mismatch.push({
        transfer_id: transfer.id,
        ledger_minor: Number(ledgerAmount),
        provider_minor: Number(providerAmount),
        currency: transfer.currency.trim(),
      });
      continue;
    }
    matched += 1;
  }

  let missingInLedger = 0;
  for (const event of providerRows) {
    if (!event.transfer_id || !ledgerById.has(event.transfer_id)) {
      missingInLedger += 1;
      details.missing_in_ledger.push({
        provider_event_id: event.provider_event_id,
        transfer_id: event.transfer_id,
        amount_minor: Number(event.amount_minor),
        currency: event.currency.trim(),
        occurred_at: event.occurred_at.toISOString(),
      });
    }
  }

  for (const [providerEventId, occurrences] of duplicateProviderIds) {
    if (occurrences > 1) details.duplicate_provider_event_ids.push({ provider_event_id: providerEventId, occurrences });
  }

  const currencyTotals: ReconciliationReport['currency_totals'] = {};
  for (const transfer of transfers) {
    const currency = transfer.currency.trim();
    const entry = (currencyTotals[currency] ??= { ledger_minor: 0, provider_minor: 0, difference_minor: 0 });
    entry.ledger_minor += Number(transfer.amount_minor);
  }
  for (const event of providerRows) {
    const currency = event.currency.trim();
    const entry = (currencyTotals[currency] ??= { ledger_minor: 0, provider_minor: 0, difference_minor: 0 });
    entry.provider_minor += Number(event.amount_minor);
  }
  for (const entry of Object.values(currencyTotals)) {
    entry.difference_minor = entry.ledger_minor - entry.provider_minor;
  }

  const totals: ReconciliationTotals = {
    ledger_transfers: transfers.length,
    provider_events: providerRows.length,
    matched,
    missing_in_feed: missingInFeed,
    missing_in_ledger: missingInLedger,
    amount_mismatch: amountMismatch,
    duplicated,
    duplicate_provider_event_ids: details.duplicate_provider_event_ids.length,
    ledger_total_minor: Object.values(currencyTotals).reduce((sum, entry) => sum + entry.ledger_minor, 0),
    provider_total_minor: Object.values(currencyTotals).reduce((sum, entry) => sum + entry.provider_minor, 0),
    difference_minor: Object.values(currencyTotals).reduce((sum, entry) => sum + entry.difference_minor, 0),
  };

  return {
    generated_at: new Date().toISOString(),
    window: { from, to },
    totals,
    currency_totals: currencyTotals,
    details,
    ok:
      totals.missing_in_feed === 0 &&
      totals.missing_in_ledger === 0 &&
      totals.amount_mismatch === 0 &&
      totals.duplicated === 0 &&
      totals.duplicate_provider_event_ids === 0,
  };
}

export function renderMarkdown(report: ReconciliationReport): string {
  const t = report.totals;
  const lines = [
    '# Reconciliation report',
    '',
    `Generated at ${report.generated_at} by \`npm run reconcile\` (ledger vs external provider feed).`,
    '',
    '| Check | Count |',
    '| --- | --- |',
    `| Ledger transfers | ${t.ledger_transfers} |`,
    `| Provider feed events | ${t.provider_events} |`,
    `| Matched (amount and currency agree) | ${t.matched} |`,
    `| Missing from provider feed | ${t.missing_in_feed} |`,
    `| In provider feed but missing from ledger | ${t.missing_in_ledger} |`,
    `| Amount or currency mismatch | ${t.amount_mismatch} |`,
    `| Duplicated provider messages for one transfer | ${t.duplicated} |`,
    `| Repeated provider event ids | ${t.duplicate_provider_event_ids} |`,
    `| Ledger total (minor units) | ${t.ledger_total_minor} |`,
    `| Provider total (minor units) | ${t.provider_total_minor} |`,
    `| Difference (minor units) | ${t.difference_minor} |`,
    '',
    `Result: ${report.ok ? 'balanced' : 'discrepancies found'}`,
    '',
  ];

  const sections: [string, string[]][] = [
    [
      'Missing from provider feed',
      report.details.missing_in_feed.map((row) => `- transfer \`${row.transfer_id}\` ${row.amount_minor} ${row.currency}`),
    ],
    [
      'In provider feed, missing from ledger',
      report.details.missing_in_ledger.map(
        (row) => `- provider event \`${row.provider_event_id}\` (transfer ${row.transfer_id ?? 'none'}) ${row.amount_minor} ${row.currency}`,
      ),
    ],
    [
      'Amount mismatches',
      report.details.amount_mismatch.map(
        (row) => `- transfer \`${row.transfer_id}\`: ledger ${row.ledger_minor}, provider ${row.provider_minor} ${row.currency}`,
      ),
    ],
    [
      'Duplicated transfers',
      report.details.duplicated.map(
        (row) => `- transfer \`${row.transfer_id}\`: ${row.provider_event_ids.join(', ')}`,
      ),
    ],
    [
      'Repeated provider event ids',
      report.details.duplicate_provider_event_ids.map(
        (row) => `- \`${row.provider_event_id}\` appears ${row.occurrences} times`,
      ),
    ],
  ];

  for (const [title, rows] of sections) {
    if (rows.length === 0) continue;
    lines.push(`## ${title}`, '', ...rows, '');
  }
  return lines.join('\n');
}

export interface WrittenReport {
  jsonPath: string;
  markdownPath: string;
}

/** Persist the machine-readable report and the human-readable summary. */
export async function writeReport(
  report: ReconciliationReport,
  options: { reportsDir?: string; markdownPath?: string; stamp?: string } = {},
): Promise<WrittenReport> {
  const reportsDir = options.reportsDir ?? join(projectRoot, 'reports');
  const markdownPath = options.markdownPath ?? join(projectRoot, 'docs', 'reconciliation-report.md');
  const stamp = options.stamp ?? report.generated_at.replace(/[:.]/g, '-');
  await mkdir(reportsDir, { recursive: true });
  await mkdir(dirname(markdownPath), { recursive: true });
  const jsonPath = join(reportsDir, `reconciliation-${stamp}.json`);
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  await writeFile(markdownPath, renderMarkdown(report), 'utf8');
  return { jsonPath, markdownPath };
}
