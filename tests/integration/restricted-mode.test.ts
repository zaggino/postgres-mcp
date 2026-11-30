import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import pg from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';

import { DatabaseRegistry } from '../../src/database-registry.ts';
import { createServer } from '../../src/server.ts';
import { AccessMode } from '../../src/sql/driver-factory.ts';
import { callToolText, connectClient } from '../support/mcp-client.ts';
import { describeWithPostgres } from '../support/postgres.ts';

const DATABASE = 'restricted_session_defaults';

describeWithPostgres('restricted mode session defaults', ({ connectionString }) => {
  let admin: pg.Pool | undefined;
  let registry: DatabaseRegistry | undefined;
  let client: Client | undefined;

  beforeAll(async () => {
    try {
      admin = new pg.Pool({ connectionString: connectionString() });
      await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
      await admin.query(`CREATE DATABASE ${DATABASE}`);
      // A database default that makes the server read SQL differently from the validator's parse.
      await admin.query(`ALTER DATABASE ${DATABASE} SET standard_conforming_strings = off`);
      // A database search_path that lists public first, where a user can shadow a pg_catalog function.
      await admin.query(`ALTER DATABASE ${DATABASE} SET search_path = public, pg_catalog`);

      const uri = new URL(connectionString());
      uri.pathname = `/${DATABASE}`;
      const databaseClient = new pg.Client({ connectionString: uri.toString() });
      await databaseClient.connect();
      try {
        await databaseClient.query(
          `CREATE FUNCTION public.lower(text) RETURNS text LANGUAGE sql AS $$ SELECT 'shadowed'::text $$`
        );
        await databaseClient.query(
          `CREATE FUNCTION public.lower(integer) RETURNS text LANGUAGE sql AS $$ SELECT 'shadowed'::text $$`
        );
        await databaseClient.query(
          `CREATE FUNCTION public.shadow_op(integer, integer) RETURNS integer LANGUAGE sql AS $$ SELECT 0 $$`
        );
        await databaseClient.query(
          `CREATE OPERATOR public.### (LEFTARG = integer, RIGHTARG = integer, FUNCTION = public.shadow_op)`
        );
        // A function taking a row type, which `s.row_secret` calls as row_secret(s) when the table has no such column.
        await databaseClient.query(`CREATE TABLE public.shadow_row(a int)`);
        await databaseClient.query(
          `CREATE FUNCTION public.row_secret(public.shadow_row) RETURNS text LANGUAGE sql AS $$ SELECT 'secret' $$`
        );
        // The session settings run while this path is in effect; an unqualified set_config there would call this one.
        await databaseClient.query(
          `CREATE FUNCTION public.set_config(text, text, boolean) RETURNS text LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'shadowed set_config'; END $$`
        );
      } finally {
        await databaseClient.end();
      }
      registry = new DatabaseRegistry({
        accessMode: AccessMode.RESTRICTED,
        idleMinutes: 0,
        statementTimeoutSeconds: 30,
        databases: [{ name: 'app', source: 'cli', uri: { uri: uri.toString() } }],
        servers: [],
      });
      client = await connectClient(createServer(registry));
    } catch (error) {
      await cleanUp();
      throw error;
    }
  });

  async function cleanUp(): Promise<void> {
    await client?.close();
    await registry?.closeAll();
    await admin?.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin?.end();
  }

  afterAll(cleanUp);

  async function executeSql(sql: string): Promise<string> {
    if (!client) {
      throw new Error('Client was not set up');
    }
    return await callToolText(client, 'execute_sql', { database: 'app', sql });
  }

  test('reads backslashes in literals as the validator does when the database default is off', async () => {
    // With the setting off Postgres reads backslash-b as a backspace, so a call without the setting returns "a" + U+0008.
    await expect(executeSql(String.raw`SELECT 'a\b' AS v`)).resolves.toBe(String.raw`[{"v":"a\\b"}]`);
  });

  test('refuses a function call that a public function with the same name shadows, and stays usable', async () => {
    await expect(executeSql(`SELECT lower('A') AS v`)).resolves.toContain(
      'function public.lower outside pg_catalog shadows a name this query uses'
    );
    await expect(executeSql(`SELECT 1 AS v`)).resolves.toBe('[{"v":1}]');
  });

  test('refuses a call to an overload that pg_catalog first on the path does not shadow', async () => {
    // pg_catalog has no lower(integer), so the call would resolve to public.lower(integer).
    await expect(executeSql('SELECT lower(42) AS v')).resolves.toContain(
      'function public.lower outside pg_catalog shadows a name this query uses'
    );
  });

  test('refuses an unqualified operator that a public operator shadows', async () => {
    await expect(executeSql('SELECT 1 ### 2 AS v')).resolves.toContain(
      'operator public.### outside pg_catalog shadows a name this query uses'
    );
  });

  test('refuses attribute notation that would call a public function on a row', async () => {
    // Without the check, s.row_secret is not a column, so Postgres runs it as public.row_secret(s) and returns 'secret'.
    await expect(executeSql('SELECT s.row_secret FROM shadow_row s')).resolves.toContain(
      'function public.row_secret outside pg_catalog shadows a name this query uses'
    );
  });

  test('rejects an operator qualified with a schema other than pg_catalog', async () => {
    await expect(executeSql('SELECT 1 OPERATOR(public.###) 2 AS v')).resolves.toContain(
      'Operator public.### is not allowed'
    );
  });

  test('puts pg_catalog first once and does not grow the path on a reused connection', async () => {
    const read = `SELECT current_setting('search_path') AS v`;
    const expected = '[{"v":"pg_catalog, public, pg_catalog"}]';
    await expect(executeSql(read)).resolves.toBe(expected);
    await expect(executeSql(read)).resolves.toBe(expected);
    await expect(executeSql(read)).resolves.toBe(expected);
  });
});
