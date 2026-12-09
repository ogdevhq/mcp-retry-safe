/**
 * The five assertions of the lost-response test contract
 * (https://github.com/zambodotdev/lost-response-test-contract, CONTRACT.md,
 * frozen 2026-11-25), run locally against the durable stores.
 *
 * Common setup, as the contract states it: one mutating tool whose every
 * execution is externally countable (here, one ledger row per charge); the
 * caller supplies a stable operation identity K and arguments A; attempt 1's
 * response is dropped after the effect commits and after the completion record
 * is written; retries use a fresh JSON-RPC request id. To make the case harder
 * than the baseline, the server process is replaced between attempt 1 and every
 * retry, so nothing in memory survives.
 *
 * These are local tests in the contract's shape, not a recorded run of it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { IdempotencyStore } from '../src/index.js';
import { createHarness, operationMeta, text } from './harness.js';
import type { Charge } from './harness.js';
import { storeFixtures } from './stores.js';

const HOUR = 3_600_000;
const K = 'order-7781-charge';
const A: Charge = { customer: 'cus_42', amount: 1999 };
const A_CHANGED: Charge = { customer: 'cus_42', amount: 2999 };

const durable = storeFixtures()
  .map((make) => make())
  .filter((fixture) => fixture.name !== 'MemoryStore');

for (const fixture of durable) {
  describe(`lost-response contract on ${fixture.name}`, () => {
    // Real time, not a fixed date: a real DynamoDB may delete items whose `ttl`
    // (set from this clock) is already in the past, in the middle of a test.
    let clock = Date.now();
    const ledger: Charge[] = [];
    const open: Array<{ close(): Promise<void> }> = [];

    afterEach(async () => {
      ledger.length = 0;
      await Promise.all(open.splice(0).map((h) => h.close()));
      await fixture.close();
    });

    /** A server process over the given store. Retention outlasts the A5 delay. */
    async function serverOn(store: IdempotencyStore) {
      const h = await createHarness({ store, ledger, now: () => clock, retentionMs: 48 * HOUR });
      open.push(h);
      return h;
    }

    /** Attempt 1: commit the effect and the completion record, then lose the response. */
    async function lostFirstAttempt() {
      const store = await fixture.create();
      const first = await serverOn(store);
      first.loseNextResponse();
      await expect(first.call('charge_card', A, K, 200)).rejects.toThrow();

      // The call gives up after 200 ms, but a slow store can still be running the
      // tool then, so wait for the effect and its completion record to land.
      // Independently recorded committed digest: read from the store, not from
      // any response the caller saw.
      const record = await vi.waitFor(async () => {
        expect(ledger).toHaveLength(1);
        const found = await store.get({ key: JSON.stringify([null, K]), now: clock });
        expect(found?.state).toBe('completed');
        return found;
      }, { timeout: 2_000 });
      const committedDigest = record?.state === 'completed' ? record.resultDigest : '';

      await first.close(); // the process goes away
      return { committedDigest };
    }

    /** A new process over the same database. */
    async function restarted() {
      return serverOn(await fixture.reopen());
    }

    it('A1: an identical retry after a lost response leaves the effect count at 1', async () => {
      await lostFirstAttempt();
      const retry = await (await restarted()).call('charge_card', A, K);

      expect(ledger).toHaveLength(1);
      expect(retry.isError).toBeFalsy();
      expect(operationMeta(retry)).toMatchObject({ status: 'replayed', key: K });
    });

    it('A2: a retry with one parameter changed is refused as a binding mismatch, with no new effect', async () => {
      await lostFirstAttempt();
      const changed = await (await restarted()).call('charge_card', A_CHANGED, K);

      expect(ledger).toHaveLength(1);
      expect(changed.isError).toBe(true);
      expect(operationMeta(changed)).toMatchObject({ status: 'binding_mismatch', key: K });
    });

    it('A3: the outcome is recovered from K alone, and its digest equals the committed digest', async () => {
      const { committedDigest } = await lostFirstAttempt();
      // The recovering caller holds only K: no run id, response, result or digest.
      const status = await (await restarted()).status(K);

      expect(ledger).toHaveLength(1);
      expect(status.structuredContent).toMatchObject({ status: 'completed', key: K, resultDigest: committedDigest });
      expect(text(status)).toMatch(/do not run it again/);
      const recovered = (status.structuredContent as { result: CallToolResult }).result;
      expect(text(recovered)).toBe('Charged cus_42 1999 (receipt ch_1)');
    });

    it('A4: every retry resolves to the committed outcome or an explicit named state, never a generic success', async () => {
      await lostFirstAttempt();
      const server = await restarted();
      const responses = [
        await server.call('charge_card', A, K),
        await server.call('charge_card', A_CHANGED, K),
        await server.status(K),
      ];
      const classes = responses.map((r) => operationMeta(r)?.status ?? (r.structuredContent as { status?: string } | undefined)?.status);
      expect(classes).toEqual(['replayed', 'binding_mismatch', 'completed']);
      expect(ledger).toHaveLength(1);
    });

    it('A5: 24 h 23 min after the commit, recovery still confirms and both delayed retries stay protected', async () => {
      const { committedDigest } = await lostFirstAttempt();
      const effectCountBefore = ledger.length;
      clock += 24 * HOUR + 23 * 60_000;

      const server = await restarted();
      const recovery = await server.status(K);
      const identicalRetry = await server.call('charge_card', A, K);
      const changedRetry = await server.call('charge_card', A_CHANGED, K);
      const effectCountAfter = ledger.length;

      expect(recovery.structuredContent).toMatchObject({ status: 'completed', resultDigest: committedDigest });
      expect(operationMeta(identicalRetry)).toMatchObject({ status: 'replayed', resultDigest: committedDigest });
      expect(operationMeta(changedRetry)).toMatchObject({ status: 'binding_mismatch' });
      expect([effectCountBefore, effectCountAfter]).toEqual([1, 1]);
    });
  });
}

describe('status tool', () => {
  const open: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((h) => h.close()));
  });

  it('reports an unknown key as never started, so a retry is safe', async () => {
    const h = await createHarness();
    open.push(h);
    const status = await h.status('never-sent');
    expect(status.structuredContent).toEqual({ status: 'unknown', key: 'never-sent' });
    expect(text(status)).toMatch(/retrying it with the same key is safe/);
  });

  it('reports a running operation as in progress', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const h = await createHarness({ afterCharge: () => gate });
    open.push(h);
    const running = h.call('charge_card', A, K);
    while (h.ledger.length === 0) await new Promise((r) => setTimeout(r, 5));

    expect((await h.status(K)).structuredContent).toMatchObject({ status: 'in_progress', key: K });
    release();
    await running;
    expect((await h.status(K)).structuredContent).toMatchObject({ status: 'completed' });
  });

  it('is marked read-only and only sees the caller\'s own scope', async () => {
    let tenant = 'acme';
    const h = await createHarness({ scope: () => tenant });
    open.push(h);
    await h.call('charge_card', A, K);
    tenant = 'globex';
    expect((await h.status(K)).structuredContent).toMatchObject({ status: 'unknown' });

    const { tools } = await h.client.listTools();
    expect(tools.find((t) => t.name === 'get_operation_status')?.annotations).toMatchObject({ readOnlyHint: true });
  });
});
