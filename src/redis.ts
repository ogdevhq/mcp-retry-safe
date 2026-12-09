import type { ClaimInput, ClaimOutcome, CompleteInput, IdempotencyStore, OperationRecord } from './store.js';

/**
 * Runs a Lua script. Adapters for the two common clients:
 *
 * ```ts
 * // ioredis
 * new RedisStore({ eval: (script, keys, args) => redis.eval(script, keys.length, ...keys, ...args) })
 * // node-redis (redis@4 and later)
 * new RedisStore({ eval: (script, keys, args) => client.eval(script, { keys, arguments: args }) })
 * ```
 */
export interface RedisEval {
  eval(script: string, keys: string[], args: string[]): Promise<unknown>;
}

export interface RedisStoreOptions {
  /** Prefix for every key the store writes. Default: `retry-safe:`. */
  prefix?: string;
}

/** Convenience adapter for an ioredis client (or anything with ioredis's `eval` signature). */
export function fromIoredis(client: { eval(script: string, numKeys: number, ...args: string[]): Promise<unknown> }): RedisEval {
  return { eval: (script, keys, args) => client.eval(script, keys.length, ...keys, ...args) };
}

/** Convenience adapter for a node-redis client (redis@4 and later). */
export function fromNodeRedis(client: { eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown> }): RedisEval {
  return { eval: (script, keys, args) => client.eval(script, { keys, arguments: args }) };
}

// Every operation is one Lua script, which Redis runs atomically.
//
// Expiry is checked against the caller's clock (ARGV now), like the other stores.
// Redis TTLs are set relative to that clock only so abandoned records are
// eventually cleaned up; they never decide an outcome.
//
// A pending record keeps a TTL of a few leases (refreshed on renew): if its
// executor died and nobody retried, the key frees itself, which has the same
// effect as a takeover.
const CLAIM = `
local key, fp, owner = KEYS[1], ARGV[1], ARGV[2]
local now, lease = tonumber(ARGV[3]), tonumber(ARGV[4])
local state = redis.call('HGET', key, 'state')
local takeover = '0'
if state == 'completed' then
  -- A record written before forget_at existed is forgotten at its expiry.
  if tonumber(redis.call('HGET', key, 'forget_at') or redis.call('HGET', key, 'expires_at')) > now then
    return redis.call('HGETALL', key)
  end
  redis.call('DEL', key)
elseif state == 'pending' then
  local leaseExpires = tonumber(redis.call('HGET', key, 'lease_expires_at'))
  if leaseExpires > now or redis.call('HGET', key, 'fingerprint') ~= fp then
    return redis.call('HGETALL', key)
  end
  takeover = '1'
end
if takeover == '0' then
  redis.call('HSET', key, 'state', 'pending', 'fingerprint', fp, 'created_at', ARGV[3])
end
redis.call('HSET', key, 'owner', owner, 'lease_expires_at', tostring(now + lease))
redis.call('PEXPIRE', key, lease * 4)
return {'__claimed', takeover}
`;

const RENEW = `
if redis.call('HGET', KEYS[1], 'state') ~= 'pending' or redis.call('HGET', KEYS[1], 'owner') ~= ARGV[1] then return 0 end
local lease = tonumber(ARGV[3])
redis.call('HSET', KEYS[1], 'lease_expires_at', tostring(tonumber(ARGV[2]) + lease))
redis.call('PEXPIRE', KEYS[1], lease * 4)
return 1
`;

const COMPLETE = `
if redis.call('HGET', KEYS[1], 'state') ~= 'pending' or redis.call('HGET', KEYS[1], 'owner') ~= ARGV[1] then return 0 end
local now, retention, forget = tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
redis.call('HDEL', KEYS[1], 'owner', 'lease_expires_at')
redis.call('HSET', KEYS[1], 'state', 'completed', 'completed_at', ARGV[2], 'expires_at', tostring(now + retention), 'forget_at', tostring(now + forget), 'result', ARGV[5], 'result_digest', ARGV[6])
redis.call('PEXPIRE', KEYS[1], forget)
return 1
`;

const RELEASE = `
if redis.call('HGET', KEYS[1], 'state') ~= 'pending' or redis.call('HGET', KEYS[1], 'owner') ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
return 1
`;

/**
 * Durable store on Redis (or Valkey, KeyDB, Dragonfly: anything that runs Lua).
 * Each operation is one script, so concurrent servers sharing a Redis never both
 * claim a key. How durable it is depends on your Redis persistence settings: with
 * no AOF or snapshots, a Redis restart forgets every record.
 */
export class RedisStore implements IdempotencyStore {
  readonly #redis: RedisEval;
  readonly #prefix: string;

  constructor(redis: RedisEval, options: RedisStoreOptions = {}) {
    this.#redis = redis;
    this.#prefix = options.prefix ?? 'retry-safe:';
  }

  async claim({ key, fingerprint, owner, now, leaseMs }: ClaimInput): Promise<ClaimOutcome> {
    const reply = await this.#redis.eval(CLAIM, [this.#prefix + key], [fingerprint, owner, String(now), String(leaseMs)]);
    const list = asList(reply);
    if (list[0] === '__claimed') return { outcome: 'claimed', takeover: list[1] === '1' };
    return { outcome: 'existing', record: toRecord(key, list) };
  }

  async renew({ key, owner, now, leaseMs }: { key: string; owner: string; now: number; leaseMs: number }): Promise<boolean> {
    return Number(await this.#redis.eval(RENEW, [this.#prefix + key], [owner, String(now), String(leaseMs)])) === 1;
  }

  async complete({ key, owner, now, retentionMs, forgetMs, result, resultDigest }: CompleteInput): Promise<boolean> {
    const reply = await this.#redis.eval(COMPLETE, [this.#prefix + key], [owner, String(now), String(retentionMs), String(forgetMs), JSON.stringify(result), resultDigest]);
    return Number(reply) === 1;
  }

  async release({ key, owner }: { key: string; owner: string }): Promise<boolean> {
    return Number(await this.#redis.eval(RELEASE, [this.#prefix + key], [owner])) === 1;
  }

  async get({ key, now }: { key: string; now: number }): Promise<OperationRecord | undefined> {
    const list = asList(await this.#redis.eval(`return redis.call('HGETALL', KEYS[1])`, [this.#prefix + key], []));
    if (list.length === 0) return undefined;
    const record = toRecord(key, list);
    if (record.state === 'completed' && record.forgetAt <= now) return undefined;
    return record;
  }
}

function asList(reply: unknown): string[] {
  if (!Array.isArray(reply)) throw new Error(`RedisStore: unexpected reply ${JSON.stringify(reply)}`);
  return reply.map((item) => (typeof item === 'string' ? item : Buffer.isBuffer(item) ? item.toString('utf8') : String(item)));
}

function toRecord(key: string, flat: string[]): OperationRecord {
  const h: Record<string, string> = {};
  for (let i = 0; i + 1 < flat.length; i += 2) h[flat[i] as string] = flat[i + 1] as string;
  if (h.state === 'pending') {
    return {
      state: 'pending',
      key,
      fingerprint: h.fingerprint ?? '',
      owner: h.owner ?? '',
      createdAt: Number(h.created_at),
      leaseExpiresAt: Number(h.lease_expires_at),
    };
  }
  return {
    state: 'completed',
    key,
    fingerprint: h.fingerprint ?? '',
    createdAt: Number(h.created_at),
    completedAt: Number(h.completed_at),
    expiresAt: Number(h.expires_at),
    forgetAt: Number(h.forget_at ?? h.expires_at),
    result: JSON.parse(h.result ?? 'null'),
    resultDigest: h.result_digest ?? '',
  };
}
