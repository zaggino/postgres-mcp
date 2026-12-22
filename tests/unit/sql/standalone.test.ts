import { expect, test } from 'vitest';

import { endsTransaction, standaloneStatement } from '../../../src/sql/standalone.ts';

test.each([
  'VACUUM',
  'VACUUM (ANALYZE) t;',
  'REINDEX TABLE t',
  'CLUSTER',
  'CREATE DATABASE d',
  'DROP DATABASE d',
  'ALTER DATABASE d SET TABLESPACE s',
  "CREATE TABLESPACE s LOCATION '/s'",
  'DROP TABLESPACE s',
  "ALTER SYSTEM SET work_mem = '8MB'",
  "CREATE SUBSCRIPTION s CONNECTION 'host=h' PUBLICATION p",
  'ALTER SUBSCRIPTION s REFRESH PUBLICATION',
  'DROP SUBSCRIPTION s',
  "COMMIT PREPARED 'x'",
  "ROLLBACK PREPARED 'x'",
])('%s has to run outside a transaction', async (sql) => {
  await expect(standaloneStatement(sql)).resolves.toEqual({ failureHint: null });
});

test.each([
  ['CREATE INDEX CONCURRENTLY ON t (a)', 'an invalid index may remain'],
  ['REINDEX INDEX CONCURRENTLY i', 'an invalid index may remain'],
  ['REINDEX (CONCURRENTLY) TABLE t', 'an invalid index may remain'],
  ['DROP INDEX CONCURRENTLY i', 'run the same DROP INDEX CONCURRENTLY again'],
  ['ALTER TABLE p DETACH PARTITION c CONCURRENTLY', 'DETACH PARTITION ... FINALIZE'],
  ['CALL p(1)', 'the work before its last COMMIT remains'],
  ['DO $$ BEGIN COMMIT; END $$', 'the work before its last COMMIT remains'],
])('%s has to run outside a transaction, and its failure hint says: %s', async (sql, hint) => {
  const standalone = await standaloneStatement(sql);

  expect(standalone?.failureHint).toContain(hint);
});

test.each([
  'ANALYZE t',
  'CREATE INDEX ON t (a)',
  'DROP INDEX i',
  'ALTER TABLE p DETACH PARTITION c',
  'COMMIT',
  'SELECT 1',
  '',
  'VACUUM t; VACUUM u',
  'CALL p(1); SELECT 1',
  'VACUUM t t t',
])('%j runs in a transaction like any other SQL', async (sql) => {
  await expect(standaloneStatement(sql)).resolves.toBeNull();
});

test.each([
  ['COMMIT; SELECT 1', true],
  ['ROLLBACK; SELECT 1', true],
  ['COMMIT AND CHAIN; SELECT 1', true],
  ["PREPARE TRANSACTION 'x'; SELECT 1", true],
  ['SAVEPOINT s; ROLLBACK TO SAVEPOINT s; SELECT 1', false],
  ['SELECT 1', false],
  ['COMMIT; SELECT 1 1 1', false],
])('whether %j ends the transaction of its call: %s', async (sql, expected) => {
  await expect(endsTransaction(sql)).resolves.toBe(expected);
});
