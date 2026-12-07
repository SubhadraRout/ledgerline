import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { verifySignature } from '../src/outbox.js';

export interface ReceiverAttempt {
  attempt: number;
  event_id: string | null;
  signature_valid: boolean;
  received_at: string;
}

/**
 * A deliberately hostile webhook receiver:
 *
 *   attempt 1        -> 500, event not processed
 *   attempt 2        -> sleeps past the dispatcher timeout, event not processed
 *   attempt 3        -> processes the event, then destroys the socket so the
 *                       dispatcher never sees the 200 and retries
 *   attempt 4+       -> processes (deduped by event id) and returns 200
 *
 * `effects` is the money this receiver actually applied, keyed by event id: if
 * dedupe works it is applied exactly once even though it was delivered more
 * than once.
 */
export class ChaosReceiver {
  private server: Server | null = null;
  private mode: 'chaos' | 'always_ok' = 'chaos';
  readonly attempts: ReceiverAttempt[] = [];
  readonly effects = new Map<string, number>();
  readonly processedEventIds: string[] = [];
  private readonly secret: string;
  private readonly slowDelayMs: number;

  constructor(secret: string, slowDelayMs = 1500) {
    this.secret = secret;
    this.slowDelayMs = slowDelayMs;
  }

  setMode(mode: 'chaos' | 'always_ok'): void {
    this.mode = mode;
  }

  get totalEffectsMinor(): number {
    return [...this.effects.values()].reduce((sum, amount) => sum + amount, 0);
  }

  get url(): string {
    const address = this.server?.address() as AddressInfo | null;
    if (!address) throw new Error('receiver is not listening');
    return `http://127.0.0.1:${address.port}/webhooks/ledgerline`;
  }

  async start(port = 0): Promise<void> {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const signatureHeader = (request.headers['ledgerline-signature'] as string | undefined) ?? null;
        const attempt = Number(request.headers['ledgerline-delivery-attempt'] ?? '0');
        const eventId = (request.headers['ledgerline-event-id'] as string | undefined) ?? null;
        const verification = verifySignature({
          secret: this.secret,
          header: signatureHeader,
          rawBody,
          toleranceSeconds: 300,
        });
        this.attempts.push({
          attempt,
          event_id: eventId,
          signature_valid: verification.valid,
          received_at: new Date().toISOString(),
        });
        if (!verification.valid) {
          response.writeHead(401).end('invalid signature');
          return;
        }

        const applyOnce = () => {
          if (!eventId) return;
          if (!this.effects.has(eventId)) {
            let amount = 0;
            try {
              const parsed = JSON.parse(rawBody) as { data?: { amount_minor?: number } };
              amount = parsed.data?.amount_minor ?? 0;
            } catch {
              amount = 0;
            }
            this.effects.set(eventId, amount);
            this.processedEventIds.push(eventId);
          }
        };

        const effectiveAttempt = this.mode === 'always_ok' ? 4 : attempt;

        if (effectiveAttempt === 1) {
          response.writeHead(500).end('chaos: deliberate 500');
          return;
        }
        if (effectiveAttempt === 2) {
          setTimeout(() => {
            try {
              if (!response.writableEnded) response.writeHead(200).end('chaos: too late');
            } catch {
              // The client already gave up and the socket is gone.
            }
          }, this.slowDelayMs);
          return;
        }
        if (effectiveAttempt === 3) {
          applyOnce();
          // Processed, but the response never reaches the dispatcher.
          request.socket.destroy();
          return;
        }
        applyOnce();
        response.writeHead(200).end(JSON.stringify({ received: true }));
      });
    });

    await new Promise<void>((resolve) => this.server!.listen(port, '127.0.0.1', resolve));
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }
}

// Standalone mode: run this receiver on its own and watch retries arrive.
//   WEBHOOK_SECRET=... npx tsx scripts/chaos-receiver.ts 4000
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] ?? 4000);
  const secret = process.env.WEBHOOK_SECRET ?? 'whsec_dev_only_do_not_use_in_production';
  const receiver = new ChaosReceiver(secret, 1500);
  await receiver.start(port);
  console.log(`chaos receiver listening on ${receiver.url}`);
  const report = () =>
    console.log(
      JSON.stringify({
        attempts: receiver.attempts,
        unique_events_applied: receiver.effects.size,
        total_effects_minor: receiver.totalEffectsMinor,
      }),
    );
  process.on('SIGINT', () => {
    report();
    void receiver.stop().then(() => process.exit(0));
  });
  setInterval(() => {
    if (receiver.attempts.length > 0) {
      console.log(
        JSON.stringify({
          attempts_so_far: receiver.attempts.length,
          outcome_of_last_attempt: receiver.attempts.at(-1),
          unique_events_applied: receiver.effects.size,
        }),
      );
    }
  }, 5000).unref();
}
