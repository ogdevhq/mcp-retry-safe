import { afterEach, describe, expect, it } from 'vitest';
import { callToolSafely } from '../src/client.js';
import { createHarness, operationMeta, text } from './harness.js';

type Harness = Awaited<ReturnType<typeof createHarness>>;
let harness: Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

const order = { customer: 'cus_42', amount: 1999 };
const params = { name: 'charge_card', arguments: order };

describe('callToolSafely', () => {
  it('retries a lost response with the same key and gets the original result: one charge', async () => {
    const h = (harness = await createHarness());
    h.loseNextResponse();
    const retries: number[] = [];

    const result = await callToolSafely(h.client, params, { timeout: 200, backoffMs: 1, beforeRetry: ({ attempt }) => void retries.push(attempt) });

    expect(retries).toEqual([2]);
    expect(h.ledger).toHaveLength(1);
    expect(text(result)).toBe('Charged cus_42 1999 (receipt ch_1)');
    expect(operationMeta(result)).toMatchObject({ status: 'replayed' });
  });

  it('generates a key when none is given, and uses the given one otherwise', async () => {
    const h = (harness = await createHarness());
    const generated = await callToolSafely(h.client, params);
    expect(operationMeta(generated)?.key).toMatch(/^[0-9a-f-]{36}$/);

    const own = await callToolSafely(h.client, params, { key: 'order-7781-charge' });
    expect(operationMeta(own)).toMatchObject({ status: 'executed', key: 'order-7781-charge' });
    const again = await callToolSafely(h.client, params, { key: 'order-7781-charge' });
    expect(operationMeta(again)).toMatchObject({ status: 'replayed' });
    expect(h.ledger).toHaveLength(2);
  });

  it('waits and asks again while the server says the operation is in progress', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const h = (harness = await createHarness({ afterCharge: () => gate }));
    const original = h.call('charge_card', order, 'op-1');
    while (h.ledger.length === 0) await new Promise((r) => setTimeout(r, 5));

    let waits = 0;
    const safe = callToolSafely(h.client, params, {
      key: 'op-1',
      maxAttempts: 50,
      maxWaitMs: 10,
      beforeRetry: () => {
        if (++waits === 3) release();
      },
    });

    const result = await safe;
    await original;
    expect(waits).toBeGreaterThanOrEqual(3);
    expect(operationMeta(result)).toMatchObject({ status: 'replayed' });
    expect(h.ledger).toHaveLength(1);
  });

  it('returns the in-progress answer once attempts run out', async () => {
    const gate = new Promise<void>(() => {});
    const h = (harness = await createHarness({ afterCharge: () => gate }));
    void h.call('charge_card', order, 'op-1').catch(() => {});
    while (h.ledger.length === 0) await new Promise((r) => setTimeout(r, 5));

    const result = await callToolSafely(h.client, params, { key: 'op-1', maxAttempts: 2, maxWaitMs: 1 });
    expect(operationMeta(result)).toMatchObject({ status: 'in_progress' });
  });

  it('gives up after maxAttempts lost responses, having charged once', async () => {
    const h = (harness = await createHarness());
    h.loseNextResponse();
    await expect(
      callToolSafely(h.client, params, { timeout: 100, maxAttempts: 3, backoffMs: 1, beforeRetry: () => h.loseNextResponse() }),
    ).rejects.toThrow(/timed out|timeout/i);
    expect(h.ledger).toHaveLength(1);
  });

  it('does not retry errors that a retry cannot fix', async () => {
    const h = (harness = await createHarness());
    let retries = 0;
    await expect(
      callToolSafely(h.client, { name: 'no_such_tool', arguments: {} }, { backoffMs: 1, beforeRetry: () => void retries++ }),
    ).rejects.toThrow();
    expect(retries).toBe(0);
  });

  it('returns tool errors as they are, without retrying', async () => {
    let retries = 0;
    const h = (harness = await createHarness({ failWith: () => 'isError' }));
    const result = await callToolSafely(h.client, params, { backoffMs: 1, beforeRetry: () => void retries++ });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('card declined');
    expect(retries).toBe(0);
  });

  it('stops waiting when aborted', async () => {
    const h = (harness = await createHarness());
    h.loseNextResponse();
    const controller = new AbortController();
    const call = callToolSafely(h.client, params, {
      timeout: 100,
      backoffMs: 10_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error('caller gave up')), 150);
    await expect(call).rejects.toThrow('caller gave up');
  });
});
