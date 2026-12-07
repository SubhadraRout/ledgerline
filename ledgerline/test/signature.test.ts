import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hashRequest, stableStringify } from '../src/idempotency.js';
import { signPayload, verifySignature } from '../src/outbox.js';

const secret = 'whsec_test_secret';

describe('webhook signatures', () => {
  it('verifies a signature it produced', () => {
    const timestamp = 1_800_000_000;
    const rawBody = JSON.stringify({ id: 'evt_1', amount: 100 });
    const header = signPayload({ secret, timestamp, rawBody });
    expect(header).toMatch(/^t=1800000000,v1=[0-9a-f]{64}$/);
    expect(verifySignature({ secret, header, rawBody, nowSeconds: timestamp }).valid).toBe(true);
  });

  it('rejects a tampered body', () => {
    const timestamp = 1_800_000_000;
    const header = signPayload({ secret, timestamp, rawBody: '{"amount":100}' });
    const result = verifySignature({ secret, header, rawBody: '{"amount":900}', nowSeconds: timestamp });
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('signature mismatch');
  });

  it('rejects a signature made with another secret', () => {
    const timestamp = 1_800_000_000;
    const rawBody = 'body';
    const header = signPayload({ secret: 'whsec_other', timestamp, rawBody });
    expect(verifySignature({ secret, header, rawBody, nowSeconds: timestamp }).valid).toBe(false);
  });

  it('rejects replays outside the tolerance window', () => {
    const timestamp = 1_800_000_000;
    const rawBody = 'body';
    const header = signPayload({ secret, timestamp, rawBody });
    const result = verifySignature({
      secret,
      header,
      rawBody,
      toleranceSeconds: 300,
      nowSeconds: timestamp + 3600,
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('timestamp outside tolerance');
  });

  it('rejects malformed or missing headers', () => {
    expect(verifySignature({ secret, header: null, rawBody: 'x' }).valid).toBe(false);
    expect(verifySignature({ secret, header: 'nonsense', rawBody: 'x' }).reason).toBe(
      'malformed signature header',
    );
    expect(verifySignature({ secret, header: 't=abc,v1=def', rawBody: 'x' }).reason).toBe(
      'invalid timestamp',
    );
  });

  it('rejects a signature of the wrong length without throwing', () => {
    const timestamp = 1_800_000_000;
    const header = `t=${timestamp},v1=${createHmac('sha256', secret).update('x').digest('hex').slice(0, 10)}`;
    const result = verifySignature({ secret, header, rawBody: 'x', nowSeconds: timestamp });
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('signature mismatch');
  });
});

describe('request fingerprints', () => {
  it('is insensitive to JSON key order', () => {
    expect(stableStringify({ b: 2, a: 1 })).toBe(stableStringify({ a: 1, b: 2 }));
    expect(hashRequest({ b: 2, a: 1 })).toBe(hashRequest({ a: 1, b: 2 }));
  });

  it('changes when any field changes', () => {
    const base = { from_account_id: 'a', to_account_id: 'b', amount_minor: 100 };
    expect(hashRequest(base)).not.toBe(hashRequest({ ...base, amount_minor: 101 }));
    expect(hashRequest(base)).not.toBe(hashRequest({ ...base, to_account_id: 'c' }));
  });

  it('ignores undefined values the way JSON does', () => {
    expect(stableStringify({ a: 1, b: undefined })).toBe('{"a":1}');
  });
});
