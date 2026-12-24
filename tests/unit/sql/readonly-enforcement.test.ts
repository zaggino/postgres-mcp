import { expect, test } from 'vitest';

import { createServer } from '../../../src/server.ts';
import { AccessMode, getSqlDriver } from '../../../src/sql/driver-factory.ts';
import { SafeSqlDriver } from '../../../src/sql/safe-sql.ts';
import { DbConnPool, SqlDriver } from '../../../src/sql/sql-driver.ts';
import { createFakePool, noRowsResult, rowsResult } from '../../support/fake-pool.ts';
import { connectClient } from '../../support/mcp-client.ts';
import { createTestRegistry } from '../../support/registry.ts';

/** The BEGIN sent, without the precheck that follows it in the same message. */
function beginOf(fake: ReturnType<typeof createFakePool>): string | undefined {
  return fake.queries.find((q) => q.text.startsWith('BEGIN'))?.text.split(';')[0];
}

async function beginStatementFor(accessMode: AccessMode, readOnly?: boolean): Promise<string | undefined> {
  const fake = createFakePool(({ text }) => [
    text.includes('pg_catalog.pg_proc') ? noRowsResult : rowsResult([{ test: 'value' }]),
  ]);
  const conn = new DbConnPool('postgresql://user:pass@localhost/db', () => fake.pool);
  const driver = getSqlDriver(accessMode, conn, { statementTimeoutSeconds: 0, trustedRoles: [], readOnly });

  await driver.executeResultSet('SELECT 1');

  return beginOf(fake);
}

test('unrestricted mode is not read-only by default', async () => {
  await expect(beginStatementFor(AccessMode.UNRESTRICTED)).resolves.toBe('BEGIN');
});

test('unrestricted mode honours readOnly=true', async () => {
  await expect(beginStatementFor(AccessMode.UNRESTRICTED, true)).resolves.toBe('BEGIN TRANSACTION READ ONLY');
});

test('restricted mode is read-only by default', async () => {
  await expect(beginStatementFor(AccessMode.RESTRICTED)).resolves.toBe('BEGIN TRANSACTION READ ONLY');
});

test('restricted mode stays read-only when readOnly=false is passed', async () => {
  await expect(beginStatementFor(AccessMode.RESTRICTED, false)).resolves.toBe('BEGIN TRANSACTION READ ONLY');
});

test.each([
  { name: 'a one-shot query', run: (driver: SafeSqlDriver) => driver.executeResultSet('SELECT 1') },
  {
    name: 'a transaction',
    run: (driver: SafeSqlDriver) => driver.transaction((tx) => tx.executeResultSet('SELECT 1')),
  },
])('a SafeSqlDriver over a writable driver still runs $name in a READ ONLY transaction', async ({ run }) => {
  const fake = createFakePool(({ text }) => [
    text.includes('pg_catalog.pg_proc') ? noRowsResult : rowsResult([{ test: 'value' }]),
  ]);
  const conn = new DbConnPool('postgresql://user:pass@localhost/db', () => fake.pool);
  const driver = new SafeSqlDriver(new SqlDriver({ conn, readOnly: false }), []);

  await run(driver);

  expect(beginOf(fake)).toBe('BEGIN TRANSACTION READ ONLY');
});

test.each([
  {
    name: 'a read-only driver',
    readOnly: true,
    run: (driver: SqlDriver) => driver.executeTable('VACUUM', { autocommit: true }),
    sent: ['SET standard_conforming_strings = on', 'BEGIN TRANSACTION READ ONLY', 'VACUUM', 'ROLLBACK'],
  },
  {
    name: 'a read-only call',
    readOnly: false,
    run: (driver: SqlDriver) => driver.executeTable('VACUUM', { autocommit: true, readOnly: true }),
    sent: ['SET standard_conforming_strings = on', 'BEGIN TRANSACTION READ ONLY', 'VACUUM', 'ROLLBACK'],
  },
  {
    name: 'executeResultSet',
    readOnly: false,
    run: (driver: SqlDriver) => driver.executeResultSet('VACUUM', null, { autocommit: true }),
    sent: ['BEGIN', 'VACUUM', 'COMMIT'],
  },
])('$name keeps its transaction when asked to run without one', async ({ readOnly, run, sent }) => {
  const fake = createFakePool();
  const conn = new DbConnPool('postgresql://user:pass@localhost/db', () => fake.pool);

  await run(new SqlDriver({ conn, readOnly }));

  // The first statement is the new pool's probe.
  expect(fake.queries.slice(1).map(({ text }) => text)).toEqual(sent);
});

async function statementsSentBy(name: string, args: Record<string, unknown>): Promise<string[]> {
  const { registry, fakes } = createTestRegistry(['app'], {
    accessMode: AccessMode.UNRESTRICTED,
    handler: () => [noRowsResult],
  });
  const client = await connectClient(createServer(registry));
  try {
    await client.callTool({ name, arguments: { database: 'app', ...args } });
  } finally {
    await client.close();
  }

  return (fakes.get('app')?.queries ?? []).map((query) => query.text);
}

test('a readOnlyHint tool runs in a READ ONLY transaction even in unrestricted mode', async () => {
  const statements = await statementsSentBy('explain_query', { sql: 'SELECT 1' });

  expect(statements).toContain('BEGIN TRANSACTION READ ONLY');
  expect(statements).not.toContain('COMMIT');
});

test('unrestricted execute_sql still opens a writable transaction', async () => {
  const statements = await statementsSentBy('execute_sql', { sql: 'SELECT 1' });

  expect(statements).toContain('BEGIN');
  expect(statements).not.toContain('BEGIN TRANSACTION READ ONLY');
});

test('a restricted transaction opens the restricted session read-only and prefixes its queries', async () => {
  const fake = createFakePool(({ text }) => [
    text.includes('pg_catalog.pg_proc') ? noRowsResult : rowsResult([{ test: 'value' }]),
  ]);
  const conn = new DbConnPool('postgresql://user:pass@localhost/db', () => fake.pool);
  const driver = getSqlDriver(AccessMode.RESTRICTED, conn, { statementTimeoutSeconds: 0, trustedRoles: [] });

  await driver.transaction((tx) => tx.executeResultSet('SELECT 1'));

  const statements = fake.queries.map((query) => query.text);
  const conforming = statements.findIndex((text) => text.includes('SET standard_conforming_strings = on'));
  const begin = statements.indexOf('BEGIN TRANSACTION READ ONLY');
  expect(conforming).toBeGreaterThanOrEqual(0);
  expect(begin).toBeGreaterThan(conforming);
  expect(statements).toContain('/* postgres-mcp */ SELECT 1');
});
