import { randomUUID } from 'node:crypto';
import { fromJsonSchema, isInputRequiredResult } from '@modelcontextprotocol/server';
import type { CallToolResult, McpServer, RegisteredTool, ServerContext } from '@modelcontextprotocol/server';
import { canonicalJson, digest } from './canonical.js';
import type { IdempotencyStore } from './store.js';

import { META_KEY } from './meta.js';
export { META_KEY };

/** `_meta` fields read as the caller's idempotency key, in order. */
export const DEFAULT_KEY_FIELDS = ['idempotency-key', 'idempotencyKey'] as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_KEY_LENGTH = 255;

export interface RetrySafeOptions {
  /** Where operation records live. Use a durable store to survive restarts. */
  store: IdempotencyStore;
  /** How long a completed result is replayed for, in ms. Default: 24 hours. */
  retentionMs?: number;
  /**
   * How long a completed operation is remembered, in ms from completion. After
   * `retentionMs` and until then, a retry with the same key is refused as
   * `expired` instead of running again; the full record stays in the store until
   * then. After it, the key is forgotten and runs as new. Default: 30 days. Must
   * be at least `retentionMs`.
   */
  rememberMs?: number;
  /** How long an executor holds a key without renewing, in ms. Default: 30 s. */
  leaseMs?: number;
  /** `_meta` fields to read the key from. Default: `idempotency-key`, `idempotencyKey`. */
  keyFields?: readonly string[];
  /**
   * Refuse calls that carry no key. Default `false`: a keyless call runs normally
   * every time, so a deliberate repeat is never blocked.
   */
  requireKey?: boolean;
  /**
   * Who a key belongs to. Keys from different scopes never collide, and nobody can
   * read or replay another scope's result. Default: the OAuth client id of the
   * request, when there is one.
   */
  scope?: (ctx: ServerContext) => string | undefined;
  /**
   * Also remember results with `isError: true`. Default `false`: a failed call is
   * assumed to have had no effect, and a retry runs again.
   */
  cacheErrors?: boolean;
  /** Clock, for tests. Default: `Date.now`. */
  now?: () => number;
}

/** What the handler is told about the operation it is running. */
export interface Operation {
  /** The caller's key, as sent. Forward it to downstream APIs that accept one. */
  key: string;
  /** SHA-256 of the canonical (tool name, arguments) pair this key is bound to. */
  fingerprint: string;
  /** True if a previous executor's lease expired and this run took the key over. */
  takeover: boolean;
}

export type RetrySafeHandler<Args> = (
  args: Args,
  ctx: ServerContext,
  operation: Operation | undefined,
) => CallToolResult | Promise<CallToolResult>;

export type OperationStatus =
  | 'executed'
  | 'replayed'
  | 'in_progress'
  | 'binding_mismatch'
  | 'expired'
  | 'missing_key'
  | 'invalid_key';

export type LookupResult =
  | { status: 'completed'; result: CallToolResult; resultDigest: string; completedAt: number; expiresAt: number }
  | { status: 'expired'; resultDigest: string; completedAt: number; expiresAt: number; forgetAt: number }
  | { status: 'in_progress'; leaseExpiresAt: number }
  | { status: 'unknown' };

export interface RetrySafe {
  /**
   * Wrap a tool handler. `name` must be the name the tool is registered under: it
   * is part of what a key is bound to, so one key cannot be reused across tools.
   */
  tool<Args>(name: string, handler: RetrySafeHandler<Args>): (args: Args, ctx: ServerContext) => Promise<CallToolResult>;
  /** Recover an operation's outcome from its key alone. */
  lookup(key: string, options?: { scope?: string }): Promise<LookupResult>;
  /**
   * Register a read-only tool (default name `get_operation_status`) that lets an
   * agent recover an operation's outcome from its key alone, without retrying it.
   * Lookups are confined to the caller's scope.
   */
  registerStatusTool(server: McpServer, options?: { name?: string; description?: string }): RegisteredTool;
}

export function retrySafe(options: RetrySafeOptions): RetrySafe {
  const store = options.store;
  const retentionMs = options.retentionMs ?? DAY_MS;
  const rememberMs = options.rememberMs ?? 30 * DAY_MS;
  if (rememberMs < retentionMs) {
    throw new RangeError(`retrySafe: rememberMs (${rememberMs}) must be at least retentionMs (${retentionMs})`);
  }
  const leaseMs = options.leaseMs ?? 30_000;
  const keyFields = options.keyFields ?? DEFAULT_KEY_FIELDS;
  const scopeOf = options.scope ?? ((ctx: ServerContext) => ctx.http?.authInfo?.clientId);
  const now = options.now ?? Date.now;

  const storeKey = (scope: string | undefined, key: string) => canonicalJson([scope ?? null, key]);

  async function lookup(key: string, lookupOptions: { scope?: string } = {}): Promise<LookupResult> {
    const record = await store.get({ key: storeKey(lookupOptions.scope, key), now: now() });
    if (record === undefined) return { status: 'unknown' };
    if (record.state === 'pending') return { status: 'in_progress', leaseExpiresAt: record.leaseExpiresAt };
    if (record.expiresAt <= now()) {
      return { status: 'expired', resultDigest: record.resultDigest, completedAt: record.completedAt, expiresAt: record.expiresAt, forgetAt: record.forgetAt };
    }
    return {
      status: 'completed',
      result: record.result as CallToolResult,
      resultDigest: record.resultDigest,
      completedAt: record.completedAt,
      expiresAt: record.expiresAt,
    };
  }

  function tool<Args>(name: string, handler: RetrySafeHandler<Args>) {
    return async (...params: unknown[]): Promise<CallToolResult> => {
      // The SDK calls `(args, ctx)` for tools with an input schema and `(ctx)` without.
      const [args, ctx] = (params.length >= 2 ? params : [undefined, params[0]]) as [Args, ServerContext];

      const key = readKey(ctx, keyFields);
      if (key === undefined) {
        if (options.requireKey) {
          return statusResult('missing_key', undefined, `This tool requires an idempotency key. Send one in _meta["${keyFields[0]}"] and reuse it when you retry.`);
        }
        return handler(args, ctx, undefined);
      }
      if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH) {
        return statusResult('invalid_key', undefined, `The idempotency key must be a non-empty string of at most ${MAX_KEY_LENGTH} characters.`);
      }

      const fingerprint = digest({ tool: name, arguments: args ?? null });
      const recordKey = storeKey(scopeOf(ctx), key);
      const owner = randomUUID();
      const claim = await store.claim({ key: recordKey, fingerprint, owner, now: now(), leaseMs });

      if (claim.outcome === 'existing') {
        const record = claim.record;
        if (record.fingerprint !== fingerprint) {
          return statusResult('binding_mismatch', key, `Idempotency key "${key}" was already used for a different call (another tool or different arguments). Nothing was executed. Use a new key for a new operation.`);
        }
        if (record.state === 'pending') {
          const retryAfterMs = Math.max(1000, record.leaseExpiresAt - now());
          return statusResult('in_progress', key, `Operation "${key}" is still running. Nothing new was executed. Retry with the same key in about ${Math.ceil(retryAfterMs / 1000)} s to get its result.`, { retryAfterMs });
        }
        if (record.expiresAt <= now()) {
          return statusResult('expired', key, `Operation "${key}" already ran, at ${new Date(record.completedAt).toISOString()}. Its result is no longer kept, so it can't be replayed. Nothing was executed. If you mean to run it again, use a new key.`, { resultDigest: record.resultDigest, completedAt: record.completedAt });
        }
        return withMeta(record.result as CallToolResult, { status: 'replayed', key, resultDigest: record.resultDigest });
      }

      const stopRenewing = keepLeaseAlive(store, recordKey, owner, leaseMs, now);
      let result: CallToolResult;
      try {
        result = await handler(args, ctx, { key, fingerprint, takeover: claim.takeover });
      } catch (error) {
        stopRenewing();
        await store.release({ key: recordKey, owner });
        throw error;
      }
      stopRenewing();

      // Multi-round-trip results and (by default) errors are not final outcomes.
      if (isInputRequiredResult(result) || (result.isError === true && !options.cacheErrors)) {
        await store.release({ key: recordKey, owner });
        return result;
      }

      const resultDigest = digest(result);
      const completed = await store.complete({ key: recordKey, owner, now: now(), retentionMs, forgetMs: rememberMs, result, resultDigest });
      return withMeta(result, { status: 'executed', key, resultDigest, ...(completed ? {} : { warning: 'lease_lost' }) });
    };
  }

  function registerStatusTool(server: McpServer, toolOptions: { name?: string; description?: string } = {}): RegisteredTool {
    const hours = Math.round((retentionMs / 3_600_000) * 10) / 10;
    const days = Math.round((rememberMs / 86_400_000) * 10) / 10;
    return server.registerTool(
      toolOptions.name ?? 'get_operation_status',
      {
        description:
          toolOptions.description ??
          `Look up an earlier tool call by the idempotency key it was sent with, without running anything. ` +
            `Use it when a call's response was lost: it returns the original result if the call finished, ` +
            `or says the call is still running, has expired, or was never recorded. Results are kept for ${hours} hours; keys are remembered for ${days} days.`,
        inputSchema: fromJsonSchema<{ key: string }>({
          type: 'object',
          properties: { key: { type: 'string', description: 'The idempotency key the original call was sent with.' } },
          required: ['key'],
        }),
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      },
      async ({ key }, ctx) => {
        const scope = scopeOf(ctx);
        const found = await lookup(key, scope === undefined ? {} : { scope });
        if (found.status === 'completed') {
          return {
            content: [
              { type: 'text', text: `Operation "${key}" finished at ${new Date(found.completedAt).toISOString()}. Its original result follows; do not run it again.` },
              ...found.result.content,
            ],
            structuredContent: { status: 'completed', key, resultDigest: found.resultDigest, completedAt: found.completedAt, expiresAt: found.expiresAt, result: found.result },
          };
        }
        if (found.status === 'expired') {
          return {
            content: [{ type: 'text', text: `Operation "${key}" finished at ${new Date(found.completedAt).toISOString()}. Its result is no longer kept, so it can't be shown; do not run it again.` }],
            structuredContent: { status: 'expired', key, resultDigest: found.resultDigest, completedAt: found.completedAt, expiresAt: found.expiresAt, forgetAt: found.forgetAt },
          };
        }
        if (found.status === 'in_progress') {
          const retryAfterMs = Math.max(1000, found.leaseExpiresAt - now());
          return {
            content: [{ type: 'text', text: `Operation "${key}" is still running. Check again in about ${Math.ceil(retryAfterMs / 1000)} s.` }],
            structuredContent: { status: 'in_progress', key, retryAfterMs },
          };
        }
        return {
          content: [
            {
              type: 'text',
              text: `No record of operation "${key}" in the last ${days} days. If it was sent within that time, it never started, so retrying it with the same key is safe.`,
            },
          ],
          structuredContent: { status: 'unknown', key },
        };
      },
    );
  }

  return { tool, lookup, registerStatusTool };
}

function readKey(ctx: ServerContext | undefined, fields: readonly string[]): unknown {
  const meta = ctx?.mcpReq?._meta as Record<string, unknown> | undefined;
  if (meta === undefined) return undefined;
  for (const field of fields) {
    if (meta[field] !== undefined) return meta[field];
  }
  return undefined;
}

function keepLeaseAlive(store: IdempotencyStore, key: string, owner: string, leaseMs: number, now: () => number): () => void {
  const timer = setInterval(() => {
    store.renew({ key, owner, now: now(), leaseMs }).catch(() => {
      // A failed renewal is not fatal: the lease simply runs out, and `complete`
      // reports the lost ownership.
    });
  }, Math.max(10, Math.floor(leaseMs / 3)));
  timer.unref?.();
  return () => clearInterval(timer);
}

function withMeta(result: CallToolResult, operation: Record<string, unknown>): CallToolResult {
  return { ...result, _meta: { ...result._meta, [META_KEY]: operation } };
}

function statusResult(status: OperationStatus, key: string | undefined, text: string, extra: Record<string, unknown> = {}): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text }],
    _meta: { [META_KEY]: { status, ...(key === undefined ? {} : { key }), ...extra } },
  };
}
