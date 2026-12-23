import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import pg from 'pg';
import { expect, it as test, vi } from 'vitest';

import { DatabaseRegistry } from '../../src/database-registry.ts';
import { createServer } from '../../src/server.ts';
import { AccessMode } from '../../src/sql/driver-factory.ts';
import type { QueryHandler } from '../support/fake-pool.ts';
import { createFakePool, databaseError, noRowsResult, rowsResult } from '../support/fake-pool.ts';
import { connectClient } from '../support/mcp-client.ts';
import { createTestRegistry } from '../support/registry.ts';

async function executeSql(accessMode: AccessMode, database: string, sql: string) {
  const { registry } = createTestRegistry(['app'], {
    accessMode,
    handler: ({ text }) => {
      if (text.includes('1/0')) {
        throw new pg.DatabaseError('division by zero', 0, 'error');
      }
      if (text.includes('pg_sleep')) {
        throw databaseError('terminating connection due to administrator command', '57P01');
      }
      return [noRowsResult];
    },
  });
  const client = await connectClient(createServer(registry));
  return await client.callTool({ name: 'execute_sql', arguments: { database, sql } });
}

test('an error Postgres raises for the statement keeps the plain upstream result without isError', async () => {
  const result = await executeSql(AccessMode.UNRESTRICTED, 'app', 'SELECT 1/0');

  expect(result).toEqual({ content: [{ type: 'text', text: 'Error: division by zero' }] });
});

test('Postgres ending the connection mid-statement is reported with isError', async () => {
  const result = await executeSql(AccessMode.UNRESTRICTED, 'app', 'SELECT pg_sleep(10)');

  expect(result).toEqual({
    content: [{ type: 'text', text: 'Error: terminating connection due to administrator command' }],
    isError: true,
  });
});

test('an unknown database is reported with isError', async () => {
  const result = await executeSql(AccessMode.UNRESTRICTED, 'missing', 'SELECT 1');

  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).toContain('Error: Unknown database');
});

test('a restricted-mode rejection is reported with isError and logged at WARNING', async () => {
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    const result = await executeSql(AccessMode.RESTRICTED, 'app', 'DROP TABLE x');

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('Error: Error validating query');
    // One line from the driver, one from the tool.
    const refusal: unknown = expect.stringMatching(/^WARNING: Error executing query: Error validating query/u);
    expect(stderr.mock.calls.map(([line]) => line)).toEqual([refusal, refusal]);
  } finally {
    stderr.mockRestore();
  }
});

test('a Postgres error while checking out a connection is reported with isError', async () => {
  const registry = new DatabaseRegistry({
    accessMode: AccessMode.UNRESTRICTED,
    idleMinutes: 0,
    statementTimeoutSeconds: 0,
    trustedRoles: [],
    databases: [{ name: 'app', source: 'cli', uri: { uri: 'postgresql://u:p@h:5432/app' } }],
    servers: [],
    poolFactory: () => {
      const { pool } = createFakePool();
      const connect = pool.connect.bind(pool);
      let checkouts = 0;
      // The pool's own connection check succeeds; the checkout for the statement is refused.
      pool.connect = () => {
        checkouts += 1;
        return checkouts === 1 ? connect() : Promise.reject(new pg.DatabaseError('too many clients', 0, 'error'));
      };
      return pool;
    },
  });
  const client = await connectClient(createServer(registry));

  const result = await client.callTool({ name: 'execute_sql', arguments: { database: 'app', sql: 'SELECT 1' } });

  expect(result).toEqual({ content: [{ type: 'text', text: 'Error: too many clients' }], isError: true });
});

async function callTool(name: string, args: Record<string, unknown>, handler: QueryHandler) {
  const { registry } = createTestRegistry(['app'], { handler });
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    const client = await connectClient(createServer(registry));
    const result = await client.callTool({ name, arguments: { database: 'app', ...args } });
    return { result, logged: stderr.mock.calls.map(([line]) => String(line)) };
  } finally {
    stderr.mockRestore();
  }
}

function callFailingTool(
  name: string,
  args: Record<string, unknown>,
  failure: () => Error = () => new Error('socket hang up')
) {
  return callTool(name, args, ({ text }) => {
    if (text.startsWith('BEGIN') || text.startsWith('ROLLBACK') || text === 'SELECT 1') {
      return [noRowsResult];
    }
    throw failure();
  });
}

test('a tool failure that is not a Postgres rejection is logged with the tool label and reported with isError', async () => {
  const { result, logged } = await callFailingTool('list_schemas', {});

  expect(result).toEqual({ content: [{ type: 'text', text: 'Error: socket hang up' }], isError: true });
  expect(logged).toContain('ERROR: Error listing schemas: socket hang up\n');
});

test('a statement Postgres rejects is logged with the tool label at WARNING', async () => {
  const { logged } = await callFailingTool('list_schemas', {}, () => databaseError('permission denied', '42501'));

  expect(logged).toContain('WARNING: Error listing schemas: permission denied\n');
});

test.each([
  ['analyze_db_health', { health_type: 'connection' }],
  ['get_top_queries', {}],
  ['analyze_workload_indexes', {}],
  ['analyze_query_indexes', { queries: ['SELECT 1'] }],
])('a %s connection failure is reported with isError', async (name, args) => {
  const { result } = await callFailingTool(name, args);

  expect(result).toEqual({ content: [{ type: 'text', text: 'Error: socket hang up' }], isError: true });
});

test('a get_top_queries statement Postgres rejects is reported without isError', async () => {
  const { result } = await callFailingTool('get_top_queries', {}, () => databaseError('permission denied', '42501'));

  expect(result).toEqual({ content: [{ type: 'text', text: 'Error: permission denied' }] });
});

test('an analyze_query_indexes statement Postgres rejects is reported with isError because the tool declares an outputSchema', async () => {
  const { result } = await callFailingTool('analyze_query_indexes', { queries: ['SELECT 1'] }, () =>
    databaseError('permission denied', '42501')
  );

  expect(result).toEqual({ content: [{ type: 'text', text: 'Error: permission denied' }], isError: true });
});

test('an invalid analyze_db_health type is reported with isError and not logged as a server error', async () => {
  const { result, logged } = await callFailingTool('analyze_db_health', { health_type: 'disk' });

  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).toContain("Invalid health types provided: 'disk'");
  expect(logged.filter((line) => line.startsWith('ERROR'))).toEqual([]);
});

/** A database with only the named extensions installed (none available to install) and every table analyzed. */
function withExtensions(...installed: string[]): QueryHandler {
  return ({ text }) => {
    if (text === 'SHOW server_version_num') {
      return [rowsResult([{ server_version_num: '160002' }])];
    }
    if (text.includes('FROM pg_extension')) {
      return [rowsResult(installed.filter((name) => text.includes(`'${name}'`)).map(() => ({ extversion: '1.0' })))];
    }
    if (text.includes('last_analyze')) {
      return [rowsResult([{ last_analyze: '2026-11-28 00:00:00+00' }])];
    }
    return [noRowsResult];
  };
}

test.each([
  ['get_top_queries', {}, [], 'CREATE EXTENSION pg_stat_statements'],
  ['analyze_workload_indexes', {}, ['hypopg'], 'CREATE EXTENSION pg_stat_statements'],
  ['analyze_query_indexes', { queries: ['SELECT 1'] }, [], 'CREATE EXTENSION hypopg'],
  [
    'explain_query',
    { sql: 'SELECT 1', hypothetical_indexes: [{ table: 't', columns: ['a'] }] },
    [],
    'CREATE EXTENSION hypopg',
  ],
])(
  '%s without its extension returns the install guidance with isError and logs no error',
  async (name, args, installed, guidance) => {
    const { result, logged } = await callTool(name, args, withExtensions(...installed));

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(guidance);
    expect(logged.filter((line) => line.startsWith('ERROR'))).toEqual([]);
  }
);

test.each([
  ['get_top_queries', {}, ['pg_stat_statements']],
  ['analyze_workload_indexes', {}, ['pg_stat_statements', 'hypopg']],
])(
  '%s with pg_stat_statements installed but not preloaded returns the preload guidance with isError',
  async (name, args, installed) => {
    const base = withExtensions(...installed);
    const { result, logged } = await callTool(name, args, (query) => {
      if (query.text.includes('FROM pg_stat_statements')) {
        throw databaseError('pg_stat_statements must be loaded via "shared_preload_libraries"', '55000');
      }
      return base(query);
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('Add `pg_stat_statements` to `shared_preload_libraries`');
    expect(logged.filter((line) => line.startsWith('ERROR'))).toEqual([]);
  }
);

test('analyze_query_indexes with nothing to recommend returns the empty structured result', async () => {
  const { result } = await callTool('analyze_query_indexes', { queries: ['SELECT 1'] }, withExtensions('hypopg'));

  expect(result.isError).toBeUndefined();
  expect(result.structuredContent).toEqual({
    summary: {
      total_recommendations: 0,
      base_cost: null,
      new_cost: null,
      improvement_multiple: null,
      total_size_bytes: 0,
    },
    recommendations: [],
    query_impact: [],
  });
});

test.each([
  ['an empty list', []],
  ['more than 10 queries', Array.from({ length: 11 }, () => 'SELECT 1')],
])('analyze_query_indexes with %s is rejected by input validation without querying', async (_case, queries) => {
  const queried: string[] = [];
  const { result, logged } = await callTool('analyze_query_indexes', { queries }, ({ text }) => {
    queried.push(text);
    return [noRowsResult];
  });

  expect(result.isError).toBe(true);
  expect(queried).toEqual([]);
  expect(logged.filter((line) => line.startsWith('ERROR'))).toEqual([]);
});

/** A database where an index on users.name halves the cost of every plan. */
function withRecommendableIndex(): QueryHandler {
  const fallback = withExtensions('hypopg');
  return (query) => {
    const { text } = query;
    if (text.includes('EXPLAIN')) {
      const cost = text.includes('COSTS TRUE') ? 50 : 100;
      const plan = { 'Node Type': 'Seq Scan', 'Startup Cost': 0, 'Total Cost': cost, 'Plan Rows': 10, 'Plan Width': 4 };
      return [rowsResult([{ 'QUERY PLAN': [{ Plan: plan }] }])];
    }
    if (text.includes('pg_catalog.pg_attribute')) {
      return [
        rowsResult([
          {
            table_name: 'users',
            oid: 16_384,
            canonical: 'users',
            schema_name: 'public',
            relname: 'users',
            column_name: 'name',
          },
        ]),
      ];
    }
    if (text.includes('pg_get_indexdef')) {
      return [rowsResult([])];
    }
    if (text.includes('AS potential_long_text')) {
      return [
        rowsResult([
          {
            table_name: 'users',
            column_name: 'name',
            data_type: 'integer',
            character_maximum_length: null,
            avg_width: 4,
            potential_long_text: false,
          },
        ]),
      ];
    }
    if (text.includes('pg_stats')) {
      return [rowsResult([{ total_width: 4, total_distinct: 100 }])];
    }
    if (text.includes('pg_total_relation_size')) {
      return [rowsResult([{ rel_size: 100_000 }])];
    }
    return fallback(query);
  };
}

test('analyze_query_indexes returns a recommendation as structuredContent and the same result as JSON text', async () => {
  const { result } = await callTool(
    'analyze_query_indexes',
    { queries: ["SELECT * FROM users WHERE name = 'x'"] },
    withRecommendableIndex()
  );

  const { content, structuredContent, isError } = CallToolResultSchema.parse(result);
  const [item] = content;
  const fromText: unknown = JSON.parse(item?.type === 'text' ? item.text : '');
  expect(isError).toBeUndefined();
  expect(structuredContent).toMatchObject({
    summary: { total_recommendations: 1, base_cost: 100, new_cost: 50, improvement_multiple: 2 },
    recommendations: [{ index_target_table: 'users', index_target_columns: ['name'] }],
  });
  expect(fromText).toEqual(structuredContent);
});

/** `withRecommendableIndex`, but the EXPLAIN of a query on the table `missing` fails with `failure`. */
function withFailingExplain(failure: Error): QueryHandler {
  const fallback = withRecommendableIndex();
  return (query) => {
    if (query.text.includes('EXPLAIN') && query.text.includes('FROM missing')) {
      throw failure;
    }
    return fallback(query);
  };
}

const MISSING_TABLE = databaseError('relation "missing" does not exist', '42P01');

test('analyze_query_indexes reports a query Postgres rejects in skipped_queries next to the recommendations', async () => {
  const { result } = await callTool(
    'analyze_query_indexes',
    { queries: ['SELECT * FROM missing WHERE a = 1', "SELECT * FROM users WHERE name = 'x'"] },
    withFailingExplain(MISSING_TABLE)
  );

  expect(result.isError).toBeUndefined();
  expect(result.structuredContent).toMatchObject({
    summary: { total_recommendations: 1 },
    skipped_queries: [{ query: 'SELECT * FROM missing WHERE a = 1', error: 'relation "missing" does not exist' }],
  });
});

test('analyze_query_indexes skips a query with several statements, whatever the first one is, and sends none of it', async () => {
  const several = ['SELECT * FROM users; COMMIT; DELETE FROM users', 'COMMIT; DELETE FROM users'];
  const sent: string[] = [];
  const answer = withRecommendableIndex();
  const { result } = await callTool(
    'analyze_query_indexes',
    { queries: [...several, "SELECT * FROM users WHERE name = 'x'"] },
    (query) => {
      sent.push(query.text);
      return answer(query);
    }
  );

  expect(result.structuredContent).toMatchObject({
    summary: { total_recommendations: 1 },
    skipped_queries: [
      { query: several[0], error: 'Only one statement can be explained, but the SQL has 3' },
      { query: several[1], error: 'Only one statement can be explained, but the SQL has 2' },
    ],
  });
  expect(sent.filter((text) => text.includes('DELETE'))).toEqual([]);
});

test('analyze_query_indexes fails with the error of the first query when none can be explained', async () => {
  const { result } = await callTool(
    'analyze_query_indexes',
    { queries: ['SELECT * FROM missing WHERE a = 1', 'SELEC 1'] },
    withFailingExplain(MISSING_TABLE)
  );

  expect(result).toEqual({
    content: [{ type: 'text', text: 'Error: relation "missing" does not exist' }],
    isError: true,
  });
});

test.each([
  ['a lost connection', new Error('socket hang up')],
  ['a server shutdown', databaseError('terminating connection due to administrator command', '57P01')],
  ['a cancel from another session', databaseError('canceling statement due to user request', '57014')],
  ['a lock timeout', databaseError('canceling statement due to lock timeout', '55P03')],
  ['a full disk', databaseError('could not extend file', '53100')],
])('analyze_query_indexes fails, without skipping the query, on %s during its EXPLAIN', async (_cause, failure) => {
  const { result } = await callTool(
    'analyze_query_indexes',
    { queries: ["SELECT * FROM users WHERE name = 'x'", 'SELECT * FROM missing WHERE a = 1'] },
    withFailingExplain(failure)
  );

  expect(result).toEqual({ content: [{ type: 'text', text: `Error: ${failure.message}` }], isError: true });
});
