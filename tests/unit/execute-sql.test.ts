import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { expect, it as test, vi } from 'vitest';

import { createServer } from '../../src/server.ts';
import { decodeArrayColumns } from '../../src/sql/array-types.ts';
import { AccessMode } from '../../src/sql/driver-factory.ts';
import { SafeSqlDriver } from '../../src/sql/safe-sql.ts';
import { QueryCancelledError } from '../../src/sql/sql-driver.ts';
import { executeSql, executeSqlTool } from '../../src/tools/sql.ts';
import { fakeExecutor } from '../support/fake-executor.ts';
import { arrayRowsResult, databaseError, noRowsResult, rowsResult } from '../support/fake-pool.ts';
import type { QueryHandler } from '../support/fake-pool.ts';
import { callToolText, connectClient } from '../support/mcp-client.ts';
import { createTestRegistry } from '../support/registry.ts';

// A type OID of an array pg has no parser for, and the OID of its element type (which has none either).
const ARRAY_OID = 99_999;
const ELEMENT_OID = 99_998;

const SQL = "SELECT ARRAY['a','b']::vt_enum[] AS v";

// By text unique to each: the restricted-mode precheck also reads pg_type, and names vt_enum and typdelim.
const isLookup = (text: string) => text.includes('AS delimiter');
const isStatement = (text: string) => text.includes(SQL);

function handlerWith(lookup: QueryHandler): QueryHandler {
  return (query) => {
    if (isLookup(query.text)) {
      return lookup(query);
    }
    return isStatement(query.text) ? [arrayRowsResult(['v'], [['{a,b}'], [null]], [ARRAY_OID])] : [noRowsResult];
  };
}

async function run(handler: QueryHandler, accessMode?: AccessMode) {
  const { registry, fakes } = createTestRegistry(['a'], { handler, accessMode });
  const client = await connectClient(createServer(registry));
  const call = () => callToolText(client, 'execute_sql', { database: 'a', sql: SQL });
  const callResult = async () =>
    CallToolResultSchema.parse(await client.callTool({ name: 'execute_sql', arguments: { database: 'a', sql: SQL } }));
  return { call, callResult, fakes };
}

test('execute_sql returns an array column pg cannot parse as a JSON array, and looks the type up once per pool', async () => {
  const { call, fakes } = await run(
    handlerWith(() => [rowsResult([{ oid: ARRAY_OID, element_oid: ELEMENT_OID, delimiter: ',' }])])
  );

  const first = await call();
  const second = await call();

  expect(JSON.parse(first)).toEqual([{ v: ['a', 'b'] }, { v: null }]);
  expect(second).toBe(first);
  expect(fakes.get('a')?.queries.filter((query) => isLookup(query.text))).toHaveLength(1);
});

test('a failed array-type lookup rolls back the execute_sql statement', async () => {
  const { callResult, fakes } = await run(
    handlerWith(() => {
      throw databaseError('permission denied for table pg_type', '42501');
    })
  );

  const result = await callResult();
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).toContain('The statement was rolled back');
  expect(JSON.stringify(result.content)).toContain('permission denied for table pg_type');

  const sent = fakes.get('a')?.queries.map((query) => query.text) ?? [];
  const statement = sent.findIndex(isStatement);
  const lookup = sent.findIndex(isLookup);
  expect(statement).toBeGreaterThan(sent.indexOf('BEGIN'));
  expect(lookup).toBeGreaterThan(statement);
  expect(sent.at(-1)).toBe('ROLLBACK');
  expect(sent).not.toContain('COMMIT');
  await expect.poll(() => fakes.get('a')?.releases.at(-1)).toBe(false);
});

test('a malformed array-type lookup row rolls back the statement and keeps the connection', async () => {
  const { callResult, fakes } = await run(
    handlerWith(() => [rowsResult([{ oid: ARRAY_OID, element_oid: ELEMENT_OID }])])
  );

  const result = await callResult();

  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).toContain('The statement was rolled back');
  const sent = fakes.get('a')?.queries.map((query) => query.text) ?? [];
  expect(sent.at(-1)).toBe('ROLLBACK');
  expect(sent).not.toContain('COMMIT');
  await expect.poll(() => fakes.get('a')?.releases.at(-1)).toBe(false);
});

test('the array type lookup passes restricted mode', async () => {
  const executor = fakeExecutor((query) =>
    isLookup(query) ? [{ oid: ARRAY_OID, element_oid: ELEMENT_OID, delimiter: ';' }] : undefined
  );
  const table = { columns: [{ name: 'v', typeOid: ARRAY_OID }], rows: [['{x;y}']], hasResultSet: true };

  const decoded = await decodeArrayColumns(table, new SafeSqlDriver(executor, []));

  expect(decoded.rows).toEqual([[['x', 'y']]]);
});

test('restricted execute_sql runs the array type lookup through restricted-mode validation', async () => {
  const { call, fakes } = await run(
    handlerWith(() => [rowsResult([{ oid: ARRAY_OID, element_oid: ELEMENT_OID, delimiter: ',' }])]),
    AccessMode.RESTRICTED
  );

  await call();

  const lookup = fakes.get('a')?.queries.find((query) => isLookup(query.text));
  expect(lookup?.text.startsWith('/* postgres-mcp */')).toBe(true);
});

test('execute_sql fails with the cancellation when the call is cancelled during the type lookup', async () => {
  const { registry, fakes } = createTestRegistry(['a'], {
    handler: handlerWith(() => {
      const fake = fakes.get('a');
      return fake ? fake.hang() : [noRowsResult];
    }),
  });
  const controller = new AbortController();

  const call = registry.use('a', (driver) => executeSql(driver, { sql: SQL }), { signal: controller.signal });
  const settled = call.catch((error: unknown) => error);
  await vi.waitFor(() => {
    expect(fakes.get('a')?.queries.some((query) => isLookup(query.text))).toBe(true);
  });
  controller.abort();

  await expect(settled).resolves.toBeInstanceOf(QueryCancelledError);
  expect(fakes.get('a')?.cancel).toHaveBeenCalledOnce();
});

const lookupWarning = (reason: string) =>
  `Warning: array values are shown as Postgres text because looking up their types failed: ${reason}. The SQL has already run; do not run it again because of this.`;

test('a failed array-type lookup after SQL that committed itself undoes nothing and returns the rows with a warning', async () => {
  const { registry, fakes } = createTestRegistry(['a'], {
    handler: handlerWith(() => {
      throw databaseError('permission denied for table pg_type', '42501');
    }),
  });
  const client = await connectClient(createServer(registry));

  const result = CallToolResultSchema.parse(
    await client.callTool({ name: 'execute_sql', arguments: { database: 'a', sql: `COMMIT; ${SQL}` } })
  );

  expect(result).toEqual({
    content: [
      { type: 'text', text: '[{"v":"{a,b}"},{"v":null}]' },
      { type: 'text', text: lookupWarning('permission denied for table pg_type') },
    ],
  });
  // What the SQL left open is committed before the lookup, whose failure rolls back.
  const sent = fakes.get('a')?.queries.map((query) => query.text) ?? [];
  expect(sent.indexOf('COMMIT')).toBeGreaterThan(sent.findIndex(isStatement));
  expect(sent.findIndex(isLookup)).toBeGreaterThan(sent.indexOf('COMMIT'));
});

test('a CALL cancelled during the type lookup still returns its row, with a warning', async () => {
  const { registry, fakes } = createTestRegistry(['a'], {
    handler: ({ text }) => {
      if (isLookup(text)) {
        return fakes.get('a')?.hang() ?? [noRowsResult];
      }
      return [text === 'CALL p()' ? arrayRowsResult(['v'], [['{a,b}']], [ARRAY_OID]) : noRowsResult];
    },
  });
  const controller = new AbortController();

  const call = registry.use('a', (driver) => executeSqlTool(AccessMode.UNRESTRICTED).run(driver, { sql: 'CALL p()' }), {
    signal: controller.signal,
  });
  await vi.waitFor(() => {
    expect(fakes.get('a')?.queries.some((query) => isLookup(query.text))).toBe(true);
  });
  controller.abort();

  await expect(call).resolves.toEqual({
    content: [
      { type: 'text', text: '[{"v":"{a,b}"}]' },
      { type: 'text', text: lookupWarning('Query cancelled') },
    ],
  });
});

test('execute_sql keeps every column of a result with duplicate column names, renaming the later ones', async () => {
  const { registry } = createTestRegistry(['a'], {
    handler: ({ text }) => [text.includes('AS a_2') ? arrayRowsResult(['a', 'a', 'a_2'], [[1, 2, 3]]) : noRowsResult],
  });
  const client = await connectClient(createServer(registry));

  const text = await callToolText(client, 'execute_sql', { database: 'a', sql: 'SELECT 1 AS a, 2 AS a, 3 AS a_2' });

  expect(text).toBe('[{"a":1,"a_3":2,"a_2":3}]');
});

/** What `execute_sql` answers for `sql` and what it sent after the new pool's probe, the session reset included. */
async function callSql(sql: string, options: Parameters<typeof createTestRegistry>[1] = {}) {
  const { registry, fakes } = createTestRegistry(['a'], options);
  const client = await connectClient(createServer(registry));
  const result = CallToolResultSchema.parse(
    await client.callTool({ name: 'execute_sql', arguments: { database: 'a', sql } })
  );
  // The probe's release, then the call's, which follows the session reset.
  await expect.poll(() => fakes.get('a')?.releases).toHaveLength(2);
  return { result, sent: fakes.get('a')?.log.slice(1) ?? [], released: fakes.get('a')?.releases.at(-1) };
}

test('execute_sql runs VACUUM outside a transaction, under the statement timeout, and resets the session after', async () => {
  const { result, sent, released } = await callSql('VACUUM t', { statementTimeoutSeconds: 5 });

  expect(result).toEqual({ content: [{ type: 'text', text: 'No results' }] });
  expect(sent.slice(0, 3)).toEqual(['SET statement_timeout = 5000', 'VACUUM t', 'DISCARD ALL']);
  expect(sent).not.toContain('COMMIT');
  expect(released).toBe(false);
});

test('execute_sql keeps VACUUM sent with another statement in the transaction, for Postgres to refuse', async () => {
  const { sent } = await callSql('INSERT INTO t VALUES (1); VACUUM t');

  expect(sent.slice(0, 3)).toEqual(['BEGIN', 'INSERT INTO t VALUES (1); VACUUM t', 'COMMIT']);
});

test('restricted execute_sql refuses VACUUM without sending it', async () => {
  const { result, sent } = await callSql('VACUUM t', { accessMode: AccessMode.RESTRICTED });

  expect(result.isError).toBe(true);
  expect(sent.filter((text) => text.includes('VACUUM'))).toEqual([]);
});

test('execute_sql reports a VACUUM Postgres rejected with its error alone', async () => {
  const { result } = await callSql('VACUUM t', {
    handler: ({ text }) => {
      if (text === 'VACUUM t') {
        throw databaseError('relation "t" does not exist', '42P01');
      }
      return [noRowsResult];
    },
  });

  expect(result).toEqual({ content: [{ type: 'text', text: 'Error: relation "t" does not exist' }] });
});

const CONCURRENT_BUILD = 'CREATE UNIQUE INDEX CONCURRENTLY i ON t (a)';
const INVALID_INDEX_HINT =
  'If the build had started, an invalid index may remain: look for it in pg_index (indisvalid = false) and drop it before retrying.';

test('execute_sql says that a concurrent index build Postgres rejected may leave an invalid index', async () => {
  const { result } = await callSql(CONCURRENT_BUILD, {
    handler: ({ text }) => {
      if (text === CONCURRENT_BUILD) {
        throw databaseError('could not create unique index "i"', '23505');
      }
      return [noRowsResult];
    },
  });

  // A statement Postgres rejected is reported without isError.
  expect(result).toEqual({
    content: [{ type: 'text', text: `Error: could not create unique index "i"\n${INVALID_INDEX_HINT}` }],
  });
});

test('execute_sql flags a concurrent index build that timed out and says it may leave an invalid index', async () => {
  // The fake fails at once; make the build appear to have run past the timeout.
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => (now += 60_000));

  const { result } = await callSql(CONCURRENT_BUILD, {
    statementTimeoutSeconds: 5,
    handler: ({ text }) => {
      if (text === CONCURRENT_BUILD) {
        throw databaseError('canceling statement due to statement timeout', '57014');
      }
      return [noRowsResult];
    },
  });
  clock.mockRestore();

  expect(result.isError).toBe(true);
  expect(JSON.stringify(result.content)).toContain('timed out after 5 seconds');
  expect(JSON.stringify(result.content)).toContain(INVALID_INDEX_HINT);
});

test('execute_sql returns the result of a VACUUM that finished before its cancel arrived, and closes the connection', async () => {
  const controller = new AbortController();
  const { registry, fakes } = createTestRegistry(['a'], {
    handler: ({ text }) => {
      if (text === 'VACUUM t') {
        controller.abort();
      }
      return [noRowsResult];
    },
  });

  const result = await registry.use(
    'a',
    (driver) => executeSqlTool(AccessMode.UNRESTRICTED).run(driver, { sql: 'VACUUM t' }),
    { signal: controller.signal }
  );

  expect(result).toEqual({ content: [{ type: 'text', text: 'No results' }] });
  expect(fakes.get('a')?.releases.at(-1)).toBe(true);
});

test.each([
  { sql: 'SELECT FROM t', names: [], rows: [[], []], expected: '[{},{}]' },
  { sql: 'SELECT FROM t WHERE false', names: [], rows: [], expected: '[]' },
  { sql: 'EXECUTE p', names: [], rows: [[], []], expected: '[{},{}]' },
  { sql: 'DELETE FROM t WHERE false RETURNING a', names: ['a'], rows: [], expected: '[]' },
])('execute_sql answers $sql, a result set without columns or rows, with $expected', async (scenario) => {
  const { sql, names, rows, expected } = scenario;
  const { result } = await callSql(sql, {
    handler: ({ text }) => [text === sql ? arrayRowsResult(names, rows) : noRowsResult],
  });

  expect(result).toEqual({ content: [{ type: 'text', text: expected }] });
});

test.each([
  'CREATE TABLE x AS SELECT FROM t',
  'SELECT INTO x FROM a UNION ALL SELECT FROM b',
  'SELECT FROM t; CREATE TABLE x()',
])('execute_sql still answers "No results" for %s', async (sql) => {
  const { result } = await callSql(sql);

  expect(result).toEqual({ content: [{ type: 'text', text: 'No results' }] });
});
