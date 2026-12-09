import {
  ConditionalCheckFailedException,
  CreateTableCommand,
  DeleteItemCommand,
  GetItemCommand,
  UpdateItemCommand,
  UpdateTimeToLiveCommand,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb';
import type { AttributeValue, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { ClaimInput, ClaimOutcome, CompleteInput, IdempotencyStore, OperationRecord } from './store.js';

export interface DynamoDBStoreOptions {
  /** Table name. Default: `retry-safe-operations`. */
  table?: string;
}

type Item = Record<string, AttributeValue>;

const DEFAULT_TABLE = 'retry-safe-operations';
const TTL_GRACE_S = 3600;

/**
 * Create the table: partition key `pk` (string), on-demand billing, and
 * DynamoDB TTL on the `ttl` attribute so forgotten records are deleted for free.
 * In production you'll usually declare the same thing in CloudFormation, CDK or
 * Terraform instead. Resolves once the table is ACTIVE.
 */
export async function createTable(client: DynamoDBClient, options: DynamoDBStoreOptions = {}): Promise<void> {
  const TableName = options.table ?? DEFAULT_TABLE;
  await client.send(
    new CreateTableCommand({
      TableName,
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
      AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
      BillingMode: 'PAY_PER_REQUEST',
    }),
  );
  // A new table takes a moment to become ACTIVE; writes before that fail.
  await waitUntilTableExists({ client, maxWaitTime: 120, minDelay: 1, maxDelay: 5 }, { TableName });
  try {
    await client.send(new UpdateTimeToLiveCommand({ TableName, TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true } }));
  } catch {
    // Some emulators don't implement TTL; expiry is enforced on read regardless.
  }
}

/**
 * Durable store on DynamoDB. Every operation is one conditional write, so any
 * number of servers (Lambda functions included) can share the table and a key is
 * claimed by exactly one of them. Reads are strongly consistent.
 *
 * Records past their forget time are ignored on read and removed by DynamoDB TTL
 * (which can lag by hours or days; that only costs storage).
 */
export class DynamoDBStore implements IdempotencyStore {
  readonly #client: DynamoDBClient;
  readonly #table: string;

  constructor(client: DynamoDBClient, options: DynamoDBStoreOptions = {}) {
    this.#client = client;
    this.#table = options.table ?? DEFAULT_TABLE;
  }

  async claim({ key, fingerprint, owner, now, leaseMs }: ClaimInput): Promise<ClaimOutcome> {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const { Attributes } = await this.#client.send(
          new UpdateItemCommand({
            TableName: this.#table,
            Key: { pk: { S: key } },
            // A takeover keeps fingerprint and created_at; a fresh claim sets them.
            UpdateExpression:
              'SET #state = :pending, fingerprint = :fp, #owner = :owner, lease_expires_at = :lease, #ttl = :ttl, ' +
              'created_at = if_not_exists(created_at, :now) ' +
              'REMOVE completed_at, expires_at, forget_at, #result, result_digest',
            ConditionExpression:
              'attribute_not_exists(pk) ' +
              // A record written before forget_at existed is forgotten at its expiry.
              'OR (#state = :completed AND (forget_at <= :now OR (attribute_not_exists(forget_at) AND expires_at <= :now))) ' +
              'OR (#state = :pending AND lease_expires_at <= :now AND fingerprint = :fp)',
            ExpressionAttributeNames: { '#state': 'state', '#owner': 'owner', '#ttl': 'ttl', '#result': 'result' },
            ExpressionAttributeValues: {
              ':pending': { S: 'pending' },
              ':completed': { S: 'completed' },
              ':fp': { S: fingerprint },
              ':owner': { S: owner },
              ':now': { N: String(now) },
              ':lease': { N: String(now + leaseMs) },
              ':ttl': { N: String(ttlSeconds(now + leaseMs * 4)) },
            },
            ReturnValues: 'ALL_OLD',
            ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
          }),
        );
        const old = Attributes;
        if (old?.state?.S === 'completed') {
          // Forgotten completed record replaced: that's a fresh operation, so reset created_at.
          await this.#client.send(
            new UpdateItemCommand({
              TableName: this.#table,
              Key: { pk: { S: key } },
              UpdateExpression: 'SET created_at = :now',
              ConditionExpression: '#owner = :owner',
              ExpressionAttributeNames: { '#owner': 'owner' },
              ExpressionAttributeValues: { ':now': { N: String(now) }, ':owner': { S: owner } },
            }),
          ).catch(() => {});
        }
        return { outcome: 'claimed', takeover: old?.state?.S === 'pending' };
      } catch (error) {
        if (!(error instanceof ConditionalCheckFailedException)) throw error;
        // Real DynamoDB returns the existing item with the failure; emulators may not.
        const item = error.Item ?? (await this.#getItem(key));
        if (item !== undefined) return { outcome: 'existing', record: toRecord(key, item) };
        // The item vanished between the write and the read: the key is free, try again.
      }
    }
    throw new Error('DynamoDBStore: could not claim or read key after 5 attempts');
  }

  async renew({ key, owner, now, leaseMs }: { key: string; owner: string; now: number; leaseMs: number }): Promise<boolean> {
    return this.#ownerUpdate(key, owner, 'SET lease_expires_at = :lease, #ttl = :ttl', {
      ':lease': { N: String(now + leaseMs) },
      ':ttl': { N: String(ttlSeconds(now + leaseMs * 4)) },
    });
  }

  async complete({ key, owner, now, retentionMs, forgetMs, result, resultDigest }: CompleteInput): Promise<boolean> {
    return this.#ownerUpdate(
      key,
      owner,
      'SET #state = :completed, completed_at = :now, expires_at = :expires, forget_at = :forget, #result = :result, result_digest = :digest, #ttl = :ttl ' +
        'REMOVE #owner, lease_expires_at',
      {
        ':completed': { S: 'completed' },
        ':now': { N: String(now) },
        ':expires': { N: String(now + retentionMs) },
        ':forget': { N: String(now + forgetMs) },
        // A string, not a map: the replay must be exactly what was stored.
        ':result': { S: JSON.stringify(result) },
        ':digest': { S: resultDigest },
        ':ttl': { N: String(ttlSeconds(now + forgetMs)) },
      },
    );
  }

  async release({ key, owner }: { key: string; owner: string }): Promise<boolean> {
    try {
      await this.#client.send(
        new DeleteItemCommand({
          TableName: this.#table,
          Key: { pk: { S: key } },
          ConditionExpression: '#state = :pending AND #owner = :owner',
          ExpressionAttributeNames: { '#state': 'state', '#owner': 'owner' },
          ExpressionAttributeValues: { ':pending': { S: 'pending' }, ':owner': { S: owner } },
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }

  async get({ key, now }: { key: string; now: number }): Promise<OperationRecord | undefined> {
    const item = await this.#getItem(key);
    if (item === undefined) return undefined;
    const record = toRecord(key, item);
    if (record.state === 'completed' && record.forgetAt <= now) return undefined;
    return record;
  }

  async #getItem(key: string): Promise<Item | undefined> {
    const { Item } = await this.#client.send(new GetItemCommand({ TableName: this.#table, Key: { pk: { S: key } }, ConsistentRead: true }));
    return Item;
  }

  async #ownerUpdate(key: string, owner: string, UpdateExpression: string, values: Item): Promise<boolean> {
    const names: Record<string, string> = { '#state': 'state', '#owner': 'owner' };
    if (UpdateExpression.includes('#ttl')) names['#ttl'] = 'ttl';
    if (UpdateExpression.includes('#result')) names['#result'] = 'result';
    try {
      await this.#client.send(
        new UpdateItemCommand({
          TableName: this.#table,
          Key: { pk: { S: key } },
          UpdateExpression,
          ConditionExpression: '#state = :pendingState AND #owner = :ownerValue',
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: { ...values, ':pendingState': { S: 'pending' }, ':ownerValue': { S: owner } },
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }
}

function ttlSeconds(ms: number): number {
  return Math.ceil(ms / 1000) + TTL_GRACE_S;
}

function toRecord(key: string, item: Item): OperationRecord {
  const n = (name: string) => Number(item[name]?.N);
  const s = (name: string) => item[name]?.S ?? '';
  if (s('state') === 'pending') {
    return { state: 'pending', key, fingerprint: s('fingerprint'), owner: s('owner'), createdAt: n('created_at'), leaseExpiresAt: n('lease_expires_at') };
  }
  return {
    state: 'completed',
    key,
    fingerprint: s('fingerprint'),
    createdAt: n('created_at'),
    completedAt: n('completed_at'),
    expiresAt: n('expires_at'),
    forgetAt: item.forget_at ? n('forget_at') : n('expires_at'),
    result: JSON.parse(s('result') || 'null'),
    resultDigest: s('result_digest'),
  };
}
