import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reconcile, renderMarkdown, writeReport } from '../src/reconcile.js';
import {
  createAccountViaApi,
  fundViaService,
  postTransfer,
  startTestApp,
  uniqueCode,
  type TestContext,
} from './helpers.js';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await startTestApp();
});

afterAll(async () => {
  await ctx.close();
});

async function makeTransfers(
  amounts: number[],
): Promise<{ ids: string[]; fromId: string; toId: string; windowStart: string }> {
  const code = uniqueCode('recon_src');
  const from = await createAccountViaApi(ctx.baseUrl, { code });
  const to = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('recon_dst') });
  await fundViaService(ctx.pool, code, '100.00');
  // Funding is itself a ledger transfer; the reconciliation window starts after
  // it so the expected counts cover only the transfers under test.
  const windowStart = new Date().toISOString();
  const ids: string[] = [];
  for (const amount of amounts) {
    const response = await postTransfer(
      ctx.baseUrl,
      { from_account_id: from.id, to_account_id: to.id, amount_minor: amount },
      `recon_${randomUUID()}`,
    );
    expect(response.status).toBe(201);
    ids.push(response.body.id!);
  }
  return { ids, fromId: from.id, toId: to.id, windowStart };
}

async function insertProviderEvent(input: {
  providerEventId: string;
  transferId: string | null;
  amountMinor: number;
  currency?: string;
}): Promise<void> {
  await ctx.pool.query(
    `INSERT INTO provider_events (provider_event_id, transfer_id, amount_minor, currency, occurred_at)
     VALUES ($1, $2, $3, $4, now())`,
    [input.providerEventId, input.transferId, input.amountMinor, input.currency ?? 'USD'],
  );
}

describe('reconciliation', () => {
  it('classifies matched, missing, duplicated and mismatched transfers and writes a report', async () => {
    const { ids, windowStart } = await makeTransfers([1000, 2000, 3000, 4000]);
    const [t1, t2, t3, t4] = ids as [string, string, string, string];
    const run = randomUUID().slice(0, 8);

    // t1: the provider message arrives twice with the same event id.
    await insertProviderEvent({ providerEventId: `prov_${run}_a`, transferId: t1, amountMinor: 1000 });
    await insertProviderEvent({ providerEventId: `prov_${run}_a`, transferId: t1, amountMinor: 1000 });
    // t2: two distinct provider messages for one transfer.
    await insertProviderEvent({ providerEventId: `prov_${run}_b1`, transferId: t2, amountMinor: 2000 });
    await insertProviderEvent({ providerEventId: `prov_${run}_b2`, transferId: t2, amountMinor: 2000 });
    // t3: no provider message at all.
    // t4: provider reports one minor unit less.
    await insertProviderEvent({ providerEventId: `prov_${run}_c`, transferId: t4, amountMinor: 3999 });
    // A provider message with no ledger counterpart.
    await insertProviderEvent({ providerEventId: `prov_${run}_orphan`, transferId: null, amountMinor: 4242 });

    const report = await reconcile(ctx.pool, { from: windowStart });

    console.log(
      JSON.stringify({ scenario: 'reconciliation with injected anomalies', totals: report.totals, ok: report.ok }),
    );

    expect(report.totals.ledger_transfers).toBe(4);
    expect(report.totals.provider_events).toBe(6);
    expect(report.totals.matched).toBe(0);
    expect(report.totals.duplicated).toBe(2);
    expect(report.totals.missing_in_feed).toBe(1);
    expect(report.totals.amount_mismatch).toBe(1);
    expect(report.totals.missing_in_ledger).toBe(1);
    expect(report.totals.duplicate_provider_event_ids).toBe(1);
    expect(report.totals.ledger_total_minor).toBe(10_000);
    expect(report.totals.provider_total_minor).toBe(1000 * 2 + 2000 * 2 + 3999 + 4242);
    expect(report.totals.difference_minor).toBe(10_000 - (2000 + 4000 + 3999 + 4242));
    expect(report.ok).toBe(false);
    expect(report.details.duplicated).toHaveLength(2);
    expect(report.details.missing_in_feed[0]?.transfer_id).toBe(t3);

    const dir = await mkdtemp(join(tmpdir(), 'ledgerline-recon-'));
    const paths = await writeReport(report, {
      reportsDir: dir,
      markdownPath: join(dir, 'reconciliation-report.md'),
    });
    const json = JSON.parse(await readFile(paths.jsonPath, 'utf8')) as { totals: { matched: number } };
    expect(json.totals.matched).toBe(0);
    const markdown = await readFile(paths.markdownPath, 'utf8');
    expect(markdown).toContain('# Reconciliation report');
    expect(markdown).toContain('| Missing from provider feed | 1 |');
    expect(markdown).toContain(t3);
    expect(markdown).toBe(renderMarkdown(report));
  });

  it('reports a balanced ledger when every transfer has one matching provider event', async () => {
    const { ids, windowStart } = await makeTransfers([500, 700]);
    const run = randomUUID().slice(0, 8);
    for (const [index, transferId] of ids.entries()) {
      await insertProviderEvent({
        providerEventId: `prov_${run}_ok_${index}`,
        transferId,
        amountMinor: index === 0 ? 500 : 700,
      });
    }

    const report = await reconcile(ctx.pool, { from: windowStart });
    console.log(JSON.stringify({ scenario: 'clean reconciliation', totals: report.totals, ok: report.ok }));

    expect(report.totals.ledger_transfers).toBe(2);
    expect(report.totals.matched).toBe(2);
    expect(report.totals.missing_in_feed).toBe(0);
    expect(report.totals.missing_in_ledger).toBe(0);
    expect(report.totals.amount_mismatch).toBe(0);
    expect(report.totals.duplicated).toBe(0);
    expect(report.totals.difference_minor).toBe(0);
    expect(report.ok).toBe(true);
  });
});
