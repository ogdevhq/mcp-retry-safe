import { randomUUID } from 'node:crypto';
import { SdkError, SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client';
import type { CallToolRequestOptions, CallToolResult, Client } from '@modelcontextprotocol/client';
import { META_KEY } from './meta.js';

type CallToolParams = Parameters<Client['callTool']>[0];

export interface CallToolSafelyOptions extends CallToolRequestOptions {
  /**
   * The operation's idempotency key. Default: a new random key. Pass your own to
   * tie the call to something stable on your side (an order id, a job id), so a
   * retry after your own process restarts also reuses it.
   */
  key?: string;
  /** Total attempts, the first included. Default: 4. */
  maxAttempts?: number;
  /** Wait before the second attempt, doubled each time after. Default: 250 ms. */
  backoffMs?: number;
  /** Longest single wait, including a server's "in progress, retry after" hint. Default: 30 s. */
  maxWaitMs?: number;
  /** `_meta` field the key is sent in. Default: `idempotency-key`. */
  keyField?: string;
  /**
   * Runs before every retry. Reconnect here if the transport closed: retries
   * reuse the key, so reconnecting and retrying is safe.
   */
  beforeRetry?: (info: { attempt: number; key: string; reason: unknown }) => Promise<void> | void;
}

/** A fresh random operation key. */
export function newOperationKey(): string {
  return randomUUID();
}

/**
 * Call a tool so that retrying it is safe: every attempt carries the same
 * idempotency key, so a server using `mcp-retry-safe` runs the tool at most once
 * and answers retries with the original result.
 *
 * Retries on timeouts, closed or failed connections and HTTP 429/5xx, and waits
 * and asks again when the server says the operation is still in progress. Other
 * errors, and any result from the tool itself (including `isError` results), are
 * returned or thrown as they are.
 */
export async function callToolSafely(client: Client, params: CallToolParams, options: CallToolSafelyOptions = {}): Promise<CallToolResult> {
  const { key = newOperationKey(), maxAttempts = 4, backoffMs = 250, maxWaitMs = 30_000, keyField = 'idempotency-key', beforeRetry, ...requestOptions } = options;
  const request: CallToolParams = { ...params, _meta: { ...params._meta, [keyField]: key } };

  let delay = backoffMs;
  for (let attempt = 1; ; attempt++) {
    let reason: unknown;
    let wait = delay;
    try {
      const result = (await client.callTool(request, requestOptions)) as CallToolResult;
      const operation = result._meta?.[META_KEY] as { status?: string; retryAfterMs?: number } | undefined;
      if (operation?.status !== 'in_progress') return result;
      if (attempt >= maxAttempts) return result;
      reason = result;
      wait = operation.retryAfterMs ?? delay;
    } catch (error) {
      if (!isRetryable(error) || attempt >= maxAttempts) throw error;
      reason = error;
    }

    await sleep(Math.min(wait, maxWaitMs), requestOptions.signal);
    delay *= 2;
    await beforeRetry?.({ attempt: attempt + 1, key, reason });
  }
}

const RETRYABLE_CODES = new Set<string>([
  SdkErrorCode.RequestTimeout,
  SdkErrorCode.ConnectionClosed,
  SdkErrorCode.SendFailed,
  SdkErrorCode.NotConnected,
]);

function isRetryable(error: unknown): boolean {
  if (error instanceof SdkHttpError) {
    const status = error.data?.status;
    return status === undefined || status === 429 || status >= 500;
  }
  if (error instanceof SdkError) return RETRYABLE_CODES.has(String(error.code));
  return false;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
}
