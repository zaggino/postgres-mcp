import pg from 'pg';
import { afterEach, expect, test, vi } from 'vitest';

import { AccessMode, getSqlDriver } from '../../../src/sql/driver-factory.ts';
import { queryRows } from '../../../src/sql/safe-sql.ts';
import { DbConnPool } from '../../../src/sql/sql-driver.ts';
import { createFakePool, databaseError, noRowsResult } from '../../support/fake-pool.ts';
import type { QueryHandler } from '../../support/fake-pool.ts';

const RESTRICTED_TIMEOUT_MESSAGE =
  'Query execution timed out after 30 seconds in restricted mode. Consider simplifying your query or increasing the timeout.';

afterEach(() => {
  vi.restoreAllMocks();
});

/** Makes every performance.now() read a minute later than the last, so a query always appears to have run past its timeout. */
function elapseTimeoutPerRead(): void {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => (now += 60_000));
}

function setup(handler?: QueryHandler) {
  const fake = createFakePool(handler);
  const conn = new DbConnPool('postgresql://user:pass@localhost/db', () => fake.pool);
  return { fake, conn };
}

// Statements issued after the connection probe.
function issued(fake: ReturnType<typeof createFakePool>): string[] {
  return fake.queries.map((q) => q.text).slice(1);
}

const PG_CATALOG_FIRST =
  "SELECT pg_catalog.set_config('search_path', CASE WHEN pg_catalog.current_setting('search_path') OPERATOR(pg_catalog.=) '' THEN 'pg_catalog' ELSE 'pg_catalog, ' OPERATOR(pg_catalog.||) pg_catalog.current_setting('search_path') END, false) WHERE pg_catalog.btrim(pg_catalog.split_part(pg_catalog.current_setting('search_path'), ',', 1)) OPERATOR(pg_catalog.<>) 'pg_catalog'";

test('restricted mode sets the timeout, string and search_path settings before BEGIN', async () => {
  const { fake, conn } = setup();

  await queryRows(
    getSqlDriver(AccessMode.RESTRICTED, conn, { statementTimeoutSeconds: 30, trustedRoles: [] }),
    'SELECT 1'
  );

  expect(issued(fake).slice(0, 2)).toEqual([
    `SET statement_timeout = 30000; SET standard_conforming_strings = on; ${PG_CATALOG_FIRST}`,
    'BEGIN TRANSACTION READ ONLY',
  ]);
});

test('restricted mode without a timeout still sets the restricted settings before BEGIN', async () => {
  const { fake, conn } = setup();

  await queryRows(
    getSqlDriver(AccessMode.RESTRICTED, conn, { statementTimeoutSeconds: 0, trustedRoles: [] }),
    'SELECT 1'
  );

  expect(issued(fake).slice(0, 2)).toEqual([
    `SET standard_conforming_strings = on; ${PG_CATALOG_FIRST}`,
    'BEGIN TRANSACTION READ ONLY',
  ]);
});

test('unrestricted mode sets no session settings by default', async () => {
  const { fake, conn } = setup();

  await queryRows(
    getSqlDriver(AccessMode.UNRESTRICTED, conn, { statementTimeoutSeconds: 0, trustedRoles: [] }),
    'SELECT 1'
  );

  expect(issued(fake)).toEqual(['BEGIN', 'SELECT 1', 'COMMIT']);
});

test('a read-only call in unrestricted mode reads string literals as the parser does', async () => {
  const { fake, conn } = setup();

  await queryRows(
    getSqlDriver(AccessMode.UNRESTRICTED, conn, { statementTimeoutSeconds: 0, trustedRoles: [], readOnly: true }),
    'SELECT 1'
  );

  expect(issued(fake).slice(0, 2)).toEqual(['SET standard_conforming_strings = on', 'BEGIN TRANSACTION READ ONLY']);
});

test('an explicit statementTimeoutSeconds is applied in milliseconds', async () => {
  const { fake, conn } = setup();

  await queryRows(
    getSqlDriver(AccessMode.UNRESTRICTED, conn, { statementTimeoutSeconds: 5, trustedRoles: [] }),
    'SELECT 1'
  );

  expect(issued(fake).slice(0, 2)).toEqual(['SET statement_timeout = 5000', 'BEGIN']);
});

function timingOutPool() {
  return setup(({ text }) => {
    if (text.includes('slow_table')) {
      throw databaseError('canceling statement due to statement timeout', '57014');
    }
    return [noRowsResult];
  });
}

test('restricted mode reports a Postgres statement timeout with the restricted-mode message', async () => {
  elapseTimeoutPerRead();
  const { conn } = timingOutPool();

  const pending = queryRows(
    getSqlDriver(AccessMode.RESTRICTED, conn, { statementTimeoutSeconds: 30, trustedRoles: [] }),
    'SELECT * FROM slow_table'
  );

  await expect(pending).rejects.toThrow(RESTRICTED_TIMEOUT_MESSAGE);
  await expect(pending).rejects.not.toBeInstanceOf(pg.DatabaseError);
});

test('unrestricted mode with a timeout reports it without the restricted-mode wording', async () => {
  elapseTimeoutPerRead();
  const { conn } = timingOutPool();

  const pending = queryRows(
    getSqlDriver(AccessMode.UNRESTRICTED, conn, { statementTimeoutSeconds: 5, trustedRoles: [] }),
    'SELECT * FROM slow_table'
  );

  await expect(pending).rejects.toThrow(
    'Query execution timed out after 5 seconds. Consider simplifying your query or increasing the timeout.'
  );
  await expect(pending).rejects.not.toBeInstanceOf(pg.DatabaseError);
});

test('a 57014 that arrives before the timeout elapsed is rethrown as the original Postgres error', async () => {
  const { conn } = setup(({ text }) => {
    if (text.includes('slow_table')) {
      throw databaseError('canceling statement due to user request', '57014');
    }
    return [noRowsResult];
  });

  const pending = queryRows(
    getSqlDriver(AccessMode.UNRESTRICTED, conn, { statementTimeoutSeconds: 5, trustedRoles: [] }),
    'SELECT * FROM slow_table'
  );

  await expect(pending).rejects.toBeInstanceOf(pg.DatabaseError);
  await expect(pending).rejects.toThrow('canceling statement due to user request');
});

test('aborting the signal while the statement runs cancels it in Postgres and rejects with Query cancelled', async () => {
  const controller = new AbortController();
  const fake = createFakePool(({ text }) => (text.includes('slow_table') ? fake.hang() : [noRowsResult]));
  const conn = new DbConnPool('postgresql://user:pass@localhost/db', () => fake.pool);
  const driver = getSqlDriver(AccessMode.RESTRICTED, conn, {
    signal: controller.signal,
    statementTimeoutSeconds: 30,
    trustedRoles: [],
  });

  const pending = queryRows(driver, 'SELECT * FROM slow_table');
  await expect.poll(() => fake.queries.some((q) => q.text.includes('slow_table'))).toBe(true);
  expect(fake.cancel).not.toHaveBeenCalled();
  controller.abort();

  await expect(pending).rejects.toThrow('Query cancelled');
  await expect(pending).rejects.not.toBeInstanceOf(pg.DatabaseError);
  expect(fake.cancel).toHaveBeenCalledOnce();
});

test('a signal aborted before the call sends no statement', async () => {
  const { fake, conn } = setup();
  const driver = getSqlDriver(AccessMode.UNRESTRICTED, conn, {
    signal: AbortSignal.abort(),
    statementTimeoutSeconds: 0,
    trustedRoles: [],
  });

  await expect(queryRows(driver, 'SELECT 1')).rejects.toThrow('Query cancelled');

  expect(fake.queries).toEqual([]);
});

test('a cancelled call does not invalidate the pool, so the next call does not reconnect', async () => {
  const controller = new AbortController();
  const fake = createFakePool(({ text }) => (text.includes('slow_table') ? fake.hang() : [noRowsResult]));
  const conn = new DbConnPool('postgresql://user:pass@localhost/db', () => fake.pool);

  const cancelled = queryRows(
    getSqlDriver(AccessMode.UNRESTRICTED, conn, {
      signal: controller.signal,
      statementTimeoutSeconds: 0,
      trustedRoles: [],
    }),
    'SELECT * FROM slow_table'
  );
  await expect.poll(() => fake.queries.some((q) => q.text.includes('slow_table'))).toBe(true);
  controller.abort();
  await expect(cancelled).rejects.toThrow('Query cancelled');
  await queryRows(
    getSqlDriver(AccessMode.UNRESTRICTED, conn, { statementTimeoutSeconds: 0, trustedRoles: [] }),
    'SELECT 2'
  );

  expect(conn.isValid).toBe(true);
  expect(fake.queries.filter((q) => q.text === 'SELECT 1')).toHaveLength(1);
});
