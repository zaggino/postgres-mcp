import { expect, test } from 'vitest';

import { standaloneStatement } from '../../../src/sql/standalone.ts';

test.each([
  'VACUUM',
  'VACUUM (ANALYZE) t;',
  'DROP INDEX CONCURRENTLY i',
  'ALTER TABLE p DETACH PARTITION c CONCURRENTLY',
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
  await expect(standaloneStatement(sql)).resolves.toEqual({ buildsIndexConcurrently: false });
});

test.each(['CREATE INDEX CONCURRENTLY ON t (a)', 'REINDEX INDEX CONCURRENTLY i', 'REINDEX (CONCURRENTLY) TABLE t'])(
  '%s has to run outside a transaction and builds an index concurrently',
  async (sql) => {
    await expect(standaloneStatement(sql)).resolves.toEqual({ buildsIndexConcurrently: true });
  }
);

test.each([
  'ANALYZE t',
  'CREATE INDEX ON t (a)',
  'DROP INDEX i',
  'ALTER TABLE p DETACH PARTITION c',
  'COMMIT',
  'SELECT 1',
  '',
  'VACUUM t; VACUUM u',
  'VACUUM t t t',
])('%j runs in a transaction like any other SQL', async (sql) => {
  await expect(standaloneStatement(sql)).resolves.toBeNull();
});
