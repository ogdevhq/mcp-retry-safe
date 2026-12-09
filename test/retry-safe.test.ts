import { afterEach, describe, expect, it } from 'vitest';
import { MemoryStore, digest, retrySafe } from '../src/index.js';
import { createHarness, operationMeta, text } from './harness.js';

type Harness = Awaited<ReturnType<typeof createHarness>>;
let harness: Harness | undefined;

async function setup(options: Parameters<typeof createHarness>[0] = {}) {
  harness = await createHarness(options);
  return harness;
}

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

const order = { customer: 'cus_42', amount: 1999 };
const DAY = 24 * 60 * 60 * 1000;

describe('A1: effect count on an identical retry after a lost response', () => {
  it('without the library, the retry charges the card a second time', async () => {
    const h = await setup({ unprotected: true });
    h.loseNextResponse();
    await expect(h.call('charge_card', order, 'op-1', 200)).rejects.toThrow();
    await h.call('charge_card', order, 'op-1');
    expect(h.ledger).toHaveLength(2);
  });

  it('with the library, the retry replays the original result and the card is charged once', async () => {
    const h = await setup();
    h.loseNextResponse();
    await expect(h.call('charge_card', order, 'op-1', 200)).rejects.toThrow();

    const retry = await h.call('charge_card', order, 'op-1');

    expect(h.ledger).toHaveLength(1);
    expect(retry.isError).toBeFalsy();
    expect(text(retry)).toBe('Charged cus_42 1999 (receipt ch_1)');
    expect(operationMeta(retry)).toMatchObject({ status: 'replayed', key: 'op-1' });
  });

  it('the first answer and the replay carry the same result digest', async () => {
    const h = await setup();
    const first = await h.call('charge_card', order, 'op-1');
    const replay = await h.call('charge_card', order, 'op-1');
    expect(h.ledger).toHaveLength(1);
    expect(operationMeta(first)).toMatchObject({ status: 'executed' });
    expect(operationMeta(replay)?.resultDigest).toBe(operationMeta(first)?.resultDigest);
    expect(replay.structuredContent).toEqual(first.structuredContent);
  });

  it('argument key order does not change the binding', async () => {
    const h = await setup();
    await h.call('charge_card', { customer: 'cus_42', amount: 1999 }, 'op-1');
    const reordered = await h.client.callTool({
      name: 'charge_card',
      arguments: { amount: 1999, customer: 'cus_42' },
      _meta: { 'idempotency-key': 'op-1' },
    });
    expect(operationMeta(reordered)).toMatchObject({ status: 'replayed' });
    expect(h.ledger).toHaveLength(1);
  });
});

describe('A2: a retry with changed arguments is refused, not executed', () => {
  it('rejects the same key with a different amount', async () => {
    const h = await setup();
    await h.call('charge_card', order, 'op-1');
    const changed = await h.call('charge_card', { ...order, amount: 2999 }, 'op-1');

    expect(h.ledger).toHaveLength(1);
    expect(changed.isError).toBe(true);
    expect(operationMeta(changed)).toMatchObject({ status: 'binding_mismatch', key: 'op-1' });
    expect(text(changed)).toMatch(/Nothing was executed/);
  });

  it('rejects the same key on a different tool', async () => {
    const h = await setup();
    await h.call('charge_card', order, 'op-1');
    const other = await h.call('refund', order, 'op-1');
    expect(operationMeta(other)).toMatchObject({ status: 'binding_mismatch' });
  });

  it('rejects a changed retry while the original is still running', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const h = await setup({ afterCharge: () => gate });
    const first = h.call('charge_card', order, 'op-1');
    await waitFor(() => h.ledger.length === 1);

    const changed = await h.call('charge_card', { ...order, amount: 1 }, 'op-1');
    expect(operationMeta(changed)).toMatchObject({ status: 'binding_mismatch' });

    release();
    await first;
    expect(h.ledger).toHaveLength(1);
  });
});

describe('A4: every retry gets an explicit answer', () => {
  it('a retry during the original run says "in progress" instead of running again', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const h = await setup({ afterCharge: () => gate });
    const first = h.call('charge_card', order, 'op-1');
    await waitFor(() => h.ledger.length === 1);

    const concurrent = await h.call('charge_card', order, 'op-1');
    expect(concurrent.isError).toBe(true);
    expect(operationMeta(concurrent)).toMatchObject({ status: 'in_progress', key: 'op-1' });
    expect(operationMeta(concurrent)?.retryAfterMs).toBeGreaterThanOrEqual(1000);

    release();
    expect(operationMeta(await first)).toMatchObject({ status: 'executed' });
    expect(operationMeta(await h.call('charge_card', order, 'op-1'))).toMatchObject({ status: 'replayed' });
    expect(h.ledger).toHaveLength(1);
  });

  it('refuses keyless calls when a key is required', async () => {
    const h = await setup({ requireKey: true });
    const result = await h.call('charge_card', order);
    expect(operationMeta(result)).toMatchObject({ status: 'missing_key' });
    expect(h.ledger).toHaveLength(0);
  });

  it('refuses an empty or oversized key', async () => {
    const h = await setup();
    expect(operationMeta(await h.call('charge_card', order, ''))).toMatchObject({ status: 'invalid_key' });
    expect(operationMeta(await h.call('charge_card', order, 'x'.repeat(256)))).toMatchObject({ status: 'invalid_key' });
    expect(h.ledger).toHaveLength(0);
  });
});

describe('what is deliberately not deduplicated', () => {
  it('keyless calls run every time, so a deliberate repeat is never blocked', async () => {
    const h = await setup();
    await h.call('charge_card', order);
    const second = await h.call('charge_card', order);
    expect(h.ledger).toHaveLength(2);
    expect(operationMeta(second)).toBeUndefined();
  });

  it('a new key is a new operation', async () => {
    const h = await setup();
    await h.call('charge_card', order, 'op-1');
    await h.call('charge_card', order, 'op-2');
    expect(h.ledger).toHaveLength(2);
  });

  it('a thrown error is not remembered: the retry runs again', async () => {
    let attempts = 0;
    const h = await setup({ failWith: () => (attempts++ === 0 ? 'throw' : undefined) });
    const failed = await h.call('charge_card', order, 'op-1');
    expect(failed.isError).toBe(true);
    const retry = await h.call('charge_card', order, 'op-1');
    expect(operationMeta(retry)).toMatchObject({ status: 'executed' });
    expect(h.ledger).toHaveLength(1);
  });

  it('an isError result is not remembered unless cacheErrors is set', async () => {
    let attempts = 0;
    const h = await setup({ failWith: () => (attempts++ === 0 ? 'isError' : undefined) });
    expect(text(await h.call('charge_card', order, 'op-1'))).toBe('card declined');
    expect(operationMeta(await h.call('charge_card', order, 'op-1'))).toMatchObject({ status: 'executed' });
  });

  it('with cacheErrors, an isError result is replayed', async () => {
    let attempts = 0;
    const h = await setup({ cacheErrors: true, failWith: () => (attempts++ === 0 ? 'isError' : undefined) });
    await h.call('charge_card', order, 'op-1');
    const retry = await h.call('charge_card', order, 'op-1');
    expect(text(retry)).toBe('card declined');
    expect(operationMeta(retry)).toMatchObject({ status: 'replayed' });
  });
});

describe('expiry, takeover and scope', () => {
  it('replays only within the retention window', async () => {
    let clock = 1_000_000;
    const h = await setup({ now: () => clock, retentionMs: 60_000 });
    await h.call('charge_card', order, 'op-1');
    clock += 59_999;
    expect(operationMeta(await h.call('charge_card', order, 'op-1'))).toMatchObject({ status: 'replayed' });
    expect(h.ledger).toHaveLength(1);
  });

  it('after retention, an identical retry is refused as expired and nothing runs', async () => {
    let clock = 1_000_000;
    const h = await setup({ now: () => clock, retentionMs: 60_000, rememberMs: 600_000 });
    const first = await h.call('charge_card', order, 'op-1');
    clock += 60_000;
    const late = await h.call('charge_card', order, 'op-1');
    expect(late.isError).toBe(true);
    expect(operationMeta(late)).toMatchObject({ status: 'expired', key: 'op-1', resultDigest: operationMeta(first)?.resultDigest });
    expect(h.ledger).toHaveLength(1);
  });

  it('after retention, a changed retry is still a binding mismatch', async () => {
    let clock = 1_000_000;
    const h = await setup({ now: () => clock, retentionMs: 60_000, rememberMs: 600_000 });
    await h.call('charge_card', order, 'op-1');
    clock += 60_000;
    expect(operationMeta(await h.call('charge_card', { ...order, amount: 2999 }, 'op-1'))).toMatchObject({ status: 'binding_mismatch' });
    expect(h.ledger).toHaveLength(1);
  });

  it('once rememberMs has passed, the key is forgotten and a call with it runs as new', async () => {
    let clock = 1_000_000;
    const h = await setup({ now: () => clock, retentionMs: 60_000, rememberMs: 600_000 });
    await h.call('charge_card', order, 'op-1');
    clock += 600_000;
    expect(operationMeta(await h.call('charge_card', order, 'op-1'))).toMatchObject({ status: 'executed' });
    expect(h.ledger).toHaveLength(2);
  });

  it('remembers keys for 30 days by default', async () => {
    let clock = 1_000_000;
    const h = await setup({ now: () => clock });
    await h.call('charge_card', order, 'op-1');
    clock += 30 * DAY - 1;
    expect(operationMeta(await h.call('charge_card', order, 'op-1'))).toMatchObject({ status: 'expired' });
    clock += 1;
    expect(operationMeta(await h.call('charge_card', order, 'op-1'))).toMatchObject({ status: 'executed' });
  });

  it('refuses a rememberMs shorter than retentionMs', () => {
    expect(() => retrySafe({ store: new MemoryStore(), retentionMs: 60_000, rememberMs: 59_999 })).toThrow(/rememberMs/);
  });

  it('takes over a key whose executor died, once its lease has run out', async () => {
    let clock = 1_000_000;
    const store = new MemoryStore();
    const h = await setup({ store, now: () => clock, leaseMs: 5_000 });
    // Another process claimed the key, then crashed before finishing.
    const fingerprint = digest({ tool: 'charge_card', arguments: order });
    const key = JSON.stringify([null, 'op-1']);
    await store.claim({ key, fingerprint, owner: 'dead-process', now: clock, leaseMs: 5_000 });

    expect(operationMeta(await h.call('charge_card', order, 'op-1'))).toMatchObject({ status: 'in_progress' });
    clock += 5_000;
    expect(operationMeta(await h.call('charge_card', order, 'op-1'))).toMatchObject({ status: 'executed' });
    expect(h.ledger).toHaveLength(1);
  });

  it('keys in different scopes never collide', async () => {
    let tenant = 'acme';
    const h = await setup({ scope: () => tenant });
    await h.call('charge_card', order, 'op-1');
    tenant = 'globex';
    expect(operationMeta(await h.call('charge_card', { ...order, amount: 5 }, 'op-1'))).toMatchObject({ status: 'executed' });
    expect(h.ledger).toHaveLength(2);
  });
});

describe('lookup by key alone', () => {
  it('returns the committed outcome with a digest that matches the original answer', async () => {
    const h = await setup();
    expect(await h.safe.lookup('op-1')).toEqual({ status: 'unknown' });

    const first = await h.call('charge_card', order, 'op-1');
    const found = await h.safe.lookup('op-1');

    expect(found.status).toBe('completed');
    if (found.status !== 'completed') return;
    expect(found.resultDigest).toBe(operationMeta(first)?.resultDigest);
    expect(digest(found.result)).toBe(found.resultDigest);
    expect(h.ledger).toHaveLength(1);
  });

  it('reports an operation past its retention as expired, with its digest but not its result', async () => {
    let clock = 1_000_000;
    const h = await setup({ now: () => clock, retentionMs: 60_000, rememberMs: 600_000 });
    const first = await h.call('charge_card', order, 'op-1');
    clock += 60_000;
    expect(await h.safe.lookup('op-1')).toEqual({
      status: 'expired',
      resultDigest: operationMeta(first)?.resultDigest,
      completedAt: 1_000_000,
      expiresAt: 1_060_000,
      forgetAt: 1_600_000,
    });
    const status = await h.status('op-1');
    expect(status.structuredContent).toMatchObject({ status: 'expired', key: 'op-1', resultDigest: operationMeta(first)?.resultDigest, forgetAt: 1_600_000 });
    expect(status.structuredContent).not.toHaveProperty('result');
    expect(h.ledger).toHaveLength(1);
  });
});

async function waitFor(condition: () => boolean, timeoutMs = 2_000) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
