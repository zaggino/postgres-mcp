import { expect, test } from 'vitest';

import { createServer } from '../../../src/server.ts';
import { AccessMode, getSqlDriver } from '../../../src/sql/driver-factory.ts';
import { DbConnPool } from '../../../src/sql/sql-driver.ts';
import { createFakePool, noRowsResult, rowsResult } from '../../support/fake-pool.ts';
import { connectClient } from '../../support/mcp-client.ts';
import { createTestRegistry } from '../../support/registry.ts';

async function beginStatementFor(accessMode: AccessMode, forceReadonly?: boolean): Promise<string | undefined> {
  const fake = createFakePool(({ text }) => [
    text.includes('pg_catalog.pg_proc') ? noRowsResult : rowsResult([{ test: 'value' }]),
  ]);
  const conn = new DbConnPool('postgresql://user:pass@localhost/db', () => fake.pool);
  const driver = getSqlDriver(accessMode, conn, { statementTimeoutSeconds: 0, trustedRoles: [] });

  await driver.executeResultSet('SELECT 1', null, forceReadonly);

  return fake.queries.find((q) => q.text.startsWith('BEGIN'))?.text;
}

test('unrestricted mode is not read-only by default', async () => {
  await expect(beginStatementFor(AccessMode.UNRESTRICTED)).resolves.toBe('BEGIN');
});

test('unrestricted mode honours forceReadonly=true', async () => {
  await expect(beginStatementFor(AccessMode.UNRESTRICTED, true)).resolves.toBe('BEGIN TRANSACTION READ ONLY');
});

test('unrestricted mode honours forceReadonly=false', async () => {
  await expect(beginStatementFor(AccessMode.UNRESTRICTED, false)).resolves.toBe('BEGIN');
});

test('restricted mode is read-only by default', async () => {
  await expect(beginStatementFor(AccessMode.RESTRICTED)).resolves.toBe('BEGIN TRANSACTION READ ONLY');
});

test('restricted mode stays read-only when forceReadonly=false is passed', async () => {
  await expect(beginStatementFor(AccessMode.RESTRICTED, false)).resolves.toBe('BEGIN TRANSACTION READ ONLY');
});

test('restricted mode stays read-only when forceReadonly=true is passed', async () => {
  await expect(beginStatementFor(AccessMode.RESTRICTED, true)).resolves.toBe('BEGIN TRANSACTION READ ONLY');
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
