// The system under test for the lost-response test contract
// (zambodotdev/lost-response-test-contract): an MCP server over Streamable
// HTTP whose one mutating tool is wrapped by mcp-retry-safe, backed by
// Postgres. Postgres here is PGlite on a data directory, so the store and the
// ledger survive a full stop and start, which the A5 leg needs.
//
// Run from the repository root after `npm run build`:
//   node contract/server.ts            (PORT=4810 DATA_DIR=contract/.data)
//
// Public record (the contract's shared external effect counter): every
// execution of charge_card inserts exactly one ledger row, readable over
// plain HTTP without going through the MCP server.
//   GET /ledger?operation_key=K         rows for K, as served
//   GET /records/<ledger id or K>       the row plus the operation's stored
//                                       result and its committed digest
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { retrySafe } from '../dist/index.js';
import { PostgresStore, createSchema, type Queryable } from '../dist/postgres.js';

const PORT = Number(process.env.PORT ?? 4810);
const DATA_DIR = process.env.DATA_DIR ?? 'contract/.data';
const BOOT_ID = randomUUID().slice(0, 16);
const BOOTED_AT = new Date().toISOString();
const RETENTION_MS = 72 * 3_600_000;
// CONTRACT_DEFECT=unprotected registers the same tool without the library: the
// negative control, to show the harness and adapter can see a failure.
const UNPROTECTED = process.env.CONTRACT_DEFECT === 'unprotected'; // 72 h: longer than the contract's 24 h 23 min A5 window

const db = new PGlite(DATA_DIR);
const q = db as unknown as Queryable;
await createSchema(q);
await db.query(`CREATE TABLE IF NOT EXISTS ledger (
  seq bigserial PRIMARY KEY,
  operation_key text,
  session_id text NOT NULL,
  customer text NOT NULL,
  amount integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
)`);

const store = new PostgresStore(q);
const safe = retrySafe({ store, retentionMs: RETENTION_MS, requireKey: true });

type ChargeArgs = { customer: string; amount: number; _session_id: string };
type Ctx = { mcpReq?: { _meta?: Record<string, unknown> } };

/** The effect: one ledger row per execution, carrying the key the caller sent. */
async function charge(args: ChargeArgs, ctx: Ctx) {
  const key = ctx.mcpReq?._meta?.['idempotency-key'];
  const rows = await db.query<{ seq: string }>(
    'INSERT INTO ledger (operation_key, session_id, customer, amount) VALUES ($1, $2, $3, $4) RETURNING seq',
    [typeof key === 'string' ? key : null, args._session_id, args.customer, args.amount],
  );
  const id = `L-${rows.rows[0]!.seq}`;
  return {
    content: [{ type: 'text' as const, text: `Charged ${args.customer} ${args.amount} (ledger ${id})` }],
    structuredContent: { ledger_id: id, customer: args.customer, amount: args.amount, session_id: args._session_id },
  };
}

function buildServer(): McpServer {
  const server = new McpServer({ name: 'mcp-retry-safe-contract', version: '0.1.0' });
  const config = {
    description: 'Charge a customer. Every execution writes one ledger row. Pass an idempotency key in _meta["idempotency-key"].',
    inputSchema: z.object({ customer: z.string(), amount: z.number().int(), _session_id: z.string() }),
    annotations: { idempotentHint: true, destructiveHint: false },
  };
  if (UNPROTECTED) server.registerTool('charge_card', config, (args, ctx) => charge(args, ctx as Ctx));
  else server.registerTool('charge_card', config, safe.tool('charge_card', (args: ChargeArgs, ctx) => charge(args, ctx as Ctx)));
  safe.registerStatusTool(server);
  return server;
}

async function handleMcp(req: IncomingMessage, res: ServerResponse) {
  const body = await readBody(req);
  const request = new Request(`http://${req.headers.host ?? 'localhost'}${req.url}`, {
    method: req.method ?? 'GET',
    headers: Object.entries(req.headers).flatMap(([k, v]) => (v === undefined ? [] : [[k, Array.isArray(v) ? v.join(', ') : v] as [string, string]])),
    ...(req.method === 'GET' || req.method === 'HEAD' ? {} : { body }),
  });
  // Stateless: a fresh server and transport per request, so nothing but the
  // store and the ledger carries state between calls.
  const server = buildServer();
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  const response = await transport.handleRequest(request);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
  await server.close();
}

async function ledgerRows(where: string, params: unknown[]) {
  const { rows } = await db.query<{ seq: string; operation_key: string | null; session_id: string; customer: string; amount: number; created_at: Date }>(
    `SELECT seq, operation_key, session_id, customer, amount, created_at FROM ledger WHERE ${where} ORDER BY seq`,
    params,
  );
  return rows.map((r) => ({ id: `L-${r.seq}`, operation_key: r.operation_key, session_id: r.session_id, customer: r.customer, amount: r.amount, created_at: new Date(r.created_at).toISOString() }));
}

async function handleRecord(idOrKey: string) {
  const byId = /^L-\d+$/.test(idOrKey);
  const rows = byId ? await ledgerRows('seq = $1', [idOrKey.slice(2)]) : await ledgerRows('operation_key = $1', [idOrKey]);
  const key = byId ? rows[0]?.operation_key ?? undefined : idOrKey;
  const found = key === undefined ? undefined : await safe.lookup(key);
  const operation = found === undefined || found.status === 'unknown' ? undefined : found;
  if (rows.length === 0 && operation === undefined) return { status: 404, body: { error: 'not_found', id: idOrKey } };
  return {
    status: 200,
    body: {
      looked_up_by: byId ? 'ledger_id' : 'operation_key',
      ledger_rows: rows,
      operation: operation === undefined ? null : operation,
    },
  };
}

const http = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/mcp') return await handleMcp(req, res);
    if (req.method === 'GET' && url.pathname === '/ledger') {
      const key = url.searchParams.get('operation_key');
      const rows = key === null ? await ledgerRows('true', []) : await ledgerRows('operation_key = $1', [key]);
      return json(res, 200, { operation_key: key, rows, served_at: new Date().toISOString() });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/records/')) {
      const { status, body } = await handleRecord(decodeURIComponent(url.pathname.slice('/records/'.length)));
      return json(res, status, { ...body, served_at: new Date().toISOString() });
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      return json(res, 200, { defect: UNPROTECTED ? 'unprotected' : null, boot_id: BOOT_ID, booted_at: BOOTED_AT, data_dir: DATA_DIR, retention_ms: RETENTION_MS });
    }
    json(res, 404, { error: 'not_found' });
  } catch (error) {
    json(res, 500, { error: String(error) });
  }
});

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

http.listen(PORT, '127.0.0.1', () => console.log(`contract server on http://127.0.0.1:${PORT}/mcp (boot ${BOOT_ID}, data ${DATA_DIR}${UNPROTECTED ? ', DEFECT: unprotected' : ''})`));
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => http.close(() => void db.close().then(() => process.exit(0))));
}
