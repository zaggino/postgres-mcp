import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, beforeEach, expect, test } from 'vitest';

import { DatabaseRegistry } from '../../src/database-registry.ts';
import { createServer } from '../../src/server.ts';
import { AccessMode } from '../../src/sql/driver-factory.ts';
import { callToolText, connectClient } from '../support/mcp-client.ts';
import { describeWithPostgres } from '../support/postgres.ts';

describeWithPostgres('statements that cannot run in a transaction', ({ connectionString }) => {
  let registry: DatabaseRegistry;
  let client: Client;

  const execute = (sql: string): Promise<string> => callToolText(client, 'execute_sql', { database: 'app', sql });

  beforeEach(async () => {
    registry = new DatabaseRegistry({
      accessMode: AccessMode.UNRESTRICTED,
      idleMinutes: 0,
      statementTimeoutSeconds: 0,
      trustedRoles: [],
      databases: [{ name: 'app', source: 'cli', uri: { uri: connectionString() } }],
      servers: [],
    });
    client = await connectClient(createServer(registry));
    await execute(
      'DROP TABLE IF EXISTS standalone_t; CREATE TABLE standalone_t AS SELECT 1 AS a FROM generate_series(1, 2)'
    );
  });

  afterEach(async () => {
    await registry.closeAll();
  });

  test('execute_sql runs each of them on its own', async () => {
    const statements = [
      'VACUUM standalone_t',
      'CREATE INDEX CONCURRENTLY standalone_i ON standalone_t (a)',
      'REINDEX INDEX CONCURRENTLY standalone_i',
      'DROP INDEX CONCURRENTLY standalone_i',
      'CREATE DATABASE standalone_d',
      'DROP DATABASE standalone_d',
      "ALTER SYSTEM SET work_mem = '4MB'",
      'ALTER SYSTEM RESET work_mem',
    ];

    const results: string[] = [];
    for (const statement of statements) {
      results.push(await execute(statement));
    }

    expect(results).toEqual(statements.map(() => 'No results'));
  });

  test('a concurrent unique build that finds duplicates fails with the hint and does leave an invalid index', async () => {
    const result = await execute('CREATE UNIQUE INDEX CONCURRENTLY standalone_u ON standalone_t (a)');

    expect(result).toContain('could not create unique index "standalone_u"');
    expect(result).toContain('an invalid index may remain');
    await expect(execute("SELECT indisvalid FROM pg_index WHERE indexrelid = 'standalone_u'::regclass")).resolves.toBe(
      '[{"indisvalid":false}]'
    );
  });

  test('a CALL whose procedure commits returns its output parameters, and a DO that commits runs', async () => {
    await execute(`
      DROP PROCEDURE IF EXISTS standalone_p;
      DROP TYPE IF EXISTS standalone_mood;
      CREATE TYPE standalone_mood AS ENUM ('ok', 'sad');
      CREATE PROCEDURE standalone_p(INOUT moods standalone_mood[]) LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO standalone_t VALUES (2);
        COMMIT;
        moods := moods || 'sad'::standalone_mood;
      END $$`);

    await expect(execute("CALL standalone_p('{ok}')")).resolves.toBe('[{"moods":["ok","sad"]}]');
    await expect(execute('DO $$ BEGIN INSERT INTO standalone_t VALUES (3); COMMIT; END $$')).resolves.toBe(
      'No results'
    );
    await expect(execute('SELECT a FROM standalone_t WHERE a > 1 ORDER BY a')).resolves.toBe('[{"a":2},{"a":3}]');
  });

  test('SQL that commits returns an array of a type only its session has as a JSON array', async () => {
    await expect(
      execute('CREATE TEMP TABLE standalone_tmp (x int); COMMIT; SELECT ARRAY[ROW(1)::standalone_tmp] AS v')
    ).resolves.toBe('[{"v":["(1)"]}]');
  });

  test('a DO that fails after its COMMIT says that the committed work remains, and it does', async () => {
    const result = await execute(`DO $$
      BEGIN
        INSERT INTO standalone_t VALUES (2);
        COMMIT;
        INSERT INTO standalone_t VALUES (3);
        RAISE EXCEPTION 'stopped';
      END $$`);

    expect(result).toContain('Error: stopped');
    expect(result).toContain('the work before its last COMMIT remains');
    await expect(execute('SELECT a FROM standalone_t WHERE a > 1')).resolves.toBe('[{"a":2}]');
  });
});
