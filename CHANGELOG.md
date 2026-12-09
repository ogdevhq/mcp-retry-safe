# Changelog

## 0.1.0 (unreleased)

First release.

- `retrySafe().tool()` wraps an MCP SDK v2 tool handler: a call with an idempotency key in `_meta` runs at most once per key, and retries get the original result. A retry with different arguments or another tool is refused as `binding_mismatch`; a retry during the original run gets `in_progress`.
- After `retentionMs`, a repeat of a finished call gets `expired` instead of running again, until `rememberMs` (default 30 days). The status tool and `lookup()` answer `expired` too. Records written before `rememberMs` existed are forgotten at the end of their retention, and `createSchema` adds the new `forget_at` column to an existing Postgres table.
- `registerStatusTool()` adds `get_operation_status`, so an agent can recover a lost result from its key without retrying.
- Stores: `MemoryStore`, `PostgresStore` (`mcp-retry-safe/postgres`), `RedisStore` (`mcp-retry-safe/redis`) and `DynamoDBStore` (`mcp-retry-safe/dynamodb`).
- `callToolSafely()` (`mcp-retry-safe/client`) sends a stable key and retries lost responses safely.
