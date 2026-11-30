import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import pg from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';

import { DatabaseRegistry } from '../../src/database-registry.ts';
import { createServer } from '../../src/server.ts';
import { ALLOWED_FUNCTIONS } from '../../src/sql/allowlists.ts';
import { AccessMode } from '../../src/sql/driver-factory.ts';
import { ONE_ARGUMENT_FUNCTION } from '../../src/sql/shadow-check.ts';
import { callToolText, connectClient } from '../support/mcp-client.ts';
import { describeWithPostgres } from '../support/postgres.ts';

const DATABASE = 'restricted_session_defaults';

describeWithPostgres('restricted mode session defaults', ({ connectionString }) => {
  let admin: pg.Pool | undefined;
  let registry: DatabaseRegistry | undefined;
  let client: Client | undefined;
  let databaseUri: string | undefined;
  /** PostgreSQL 19 refuses `standard_conforming_strings = off`, so the database default is set only before it. */
  let acceptsNonStandardStrings = false;

  beforeAll(async () => {
    try {
      admin = new pg.Pool({ connectionString: connectionString() });
      await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
      await admin.query(`CREATE DATABASE ${DATABASE}`);
      const { rows } = await admin.query<{ version: number }>(
        `SELECT current_setting('server_version_num')::int AS version`
      );
      acceptsNonStandardStrings = (rows[0]?.version ?? 0) < 190_000;
      if (acceptsNonStandardStrings) {
        // A database default that makes the server read SQL differently from the validator's parse.
        await admin.query(`ALTER DATABASE ${DATABASE} SET standard_conforming_strings = off`);
      }
      // A database search_path that lists public first, where a user can shadow a pg_catalog function.
      await admin.query(`ALTER DATABASE ${DATABASE} SET search_path = public, pg_catalog`);

      const uri = new URL(connectionString());
      uri.pathname = `/${DATABASE}`;
      databaseUri = uri.toString();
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
        // A column named after a function off the allowlist, which must not let attribute notation call the function.
        await databaseClient.query(`CREATE TABLE public.attr_cols(pg_terminate_backend int)`);
        await databaseClient.query(`INSERT INTO public.attr_cols VALUES (7)`);
        // An extension with a one-argument function off the allowlist (hypopg_drop_index).
        await databaseClient.query(`CREATE EXTENSION IF NOT EXISTS hypopg`);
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

  /** Runs after a failed setup and again from afterAll, so it forgets what it has closed. */
  async function cleanUp(): Promise<void> {
    await client?.close();
    client = undefined;
    await registry?.closeAll();
    registry = undefined;
    await admin?.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin?.end();
    admin = undefined;
  }

  afterAll(cleanUp);

  /** A client of the test database, outside the server. */
  function databaseClientOf(): pg.Client {
    if (databaseUri === undefined) {
      throw new Error('The test database was not set up');
    }
    return new pg.Client({ connectionString: databaseUri });
  }

  async function executeSql(sql: string): Promise<string> {
    if (!client) {
      throw new Error('Client was not set up');
    }
    return await callToolText(client, 'execute_sql', { database: 'app', sql });
  }

  test('reads backslashes in literals as the validator does when the database default is off', async (context) => {
    context.skip(!acceptsNonStandardStrings, 'PostgreSQL 19 has no standard_conforming_strings = off');
    // With the setting off Postgres reads backslash-b as a backspace, so a call without the setting returns "a" + U+0008.
    await expect(executeSql(String.raw`SELECT 'a\b' AS v`)).resolves.toBe(String.raw`[{"v":"a\\b"}]`);
  });

  test('refuses a function call that a public function with the same name shadows, and stays usable', async () => {
    await expect(executeSql(`SELECT lower('A') AS v`)).resolves.toContain(
      'function public.lower outside pg_catalog shadows a name Postgres looks up for this query'
    );
    await expect(executeSql(`SELECT 1 AS v`)).resolves.toBe('[{"v":1}]');
  });

  test('refuses lower(integer), an overload pg_catalog lacks, which resolves to the public one', async () => {
    // pg_catalog has no lower(integer), so the call would resolve to public.lower(integer).
    await expect(executeSql('SELECT lower(42) AS v')).resolves.toContain(
      'function public.lower outside pg_catalog shadows a name Postgres looks up for this query'
    );
  });

  test('refuses an unqualified operator that a public operator shadows', async () => {
    await expect(executeSql('SELECT 1 ### 2 AS v')).resolves.toContain(
      'operator public.### outside pg_catalog shadows a name Postgres looks up for this query'
    );
  });

  test('refuses attribute notation that would call a public function on a row', async () => {
    // Without the check, s.row_secret is not a column, so Postgres runs it as public.row_secret(s) and returns 'secret'.
    await expect(executeSql('SELECT s.row_secret FROM shadow_row s')).resolves.toContain(
      'function public.row_secret outside pg_catalog shadows a name Postgres looks up for this query'
    );
  });

  test('refuses attribute notation that would call a pg_catalog function off the allowlist, and stays usable', async () => {
    // Without the check, Postgres runs this as pg_cancel_backend(pg_backend_pid()) and cancels the session's statement.
    await expect(executeSql('SELECT (pg_backend_pid()).pg_cancel_backend AS v')).resolves.toContain(
      'attribute pg_cancel_backend could call function pg_catalog.pg_cancel_backend, which is not allowed; to read a column of that name, write it without a qualifier'
    );
    await expect(executeSql('SELECT 1 AS v')).resolves.toBe('[{"v":1}]');
  });

  test('refuses attribute notation that would call an extension function off the allowlist', async () => {
    await expect(executeSql('SELECT (0::oid).hypopg_drop_index AS v')).resolves.toContain(
      'attribute hypopg_drop_index could call function public.hypopg_drop_index, which is not allowed; to read a column of that name, write it without a qualifier'
    );
  });

  test('runs attribute notation that calls an allowlisted function', async () => {
    await expect(executeSql('SELECT (-42).abs AS v')).resolves.toBe('[{"v":42}]');
  });

  test('reads a column named after a function off the allowlist only without a qualifier', async () => {
    await expect(executeSql('SELECT pg_terminate_backend AS v FROM attr_cols')).resolves.toBe('[{"v":7}]');
    await expect(executeSql('SELECT t.pg_terminate_backend AS v FROM attr_cols t')).resolves.toContain(
      'attribute pg_terminate_backend could call function pg_catalog.pg_terminate_backend, which is not allowed; to read a column of that name, write it without a qualifier'
    );
  });

  // While attr_cols has a pg_terminate_backend column, each of these would call pg_terminate_backend(0) if a column of
  // the name exempted it (returning false, since 0 is no backend).
  test.each([
    ['a column as qualifier', 'SELECT pid.pg_terminate_backend AS v FROM (SELECT 0 AS pid) s'],
    ['a function in FROM as qualifier', 'SELECT x.pg_terminate_backend AS v FROM CAST(0 AS int) AS x'],
    ['an expression', 'SELECT (0).pg_terminate_backend AS v'],
  ])('refuses attribute notation on %s that a column of the same name would have exempted', async (_label, sql) => {
    await expect(executeSql(sql)).resolves.toContain(
      'attribute pg_terminate_backend could call function pg_catalog.pg_terminate_backend, which is not allowed'
    );
  });

  test('allowlists every one-argument function named like a stock catalog column, so catalog queries pass', async () => {
    const databaseClient = databaseClientOf();
    await databaseClient.connect();
    try {
      // The attribute arm's candidates whose name a column outside this test's own tables carries.
      const { rows } = await databaseClient.query<{ name: string }>(`
        SELECT DISTINCT o.proname AS name
        FROM pg_proc o JOIN pg_namespace n ON n.oid = o.pronamespace
        WHERE ${ONE_ARGUMENT_FUNCTION}
          AND n.nspname = ANY (current_schemas(true))
          AND EXISTS (
            SELECT FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
            WHERE a.attname = o.proname AND NOT a.attisdropped AND c.relpersistence <> 't'
              AND a.attrelid NOT IN ('public.shadow_row'::regclass, 'public.attr_cols'::regclass)
          )`);
      expect(rows.map((row) => row.name).filter((name) => !ALLOWED_FUNCTIONS.has(name))).toEqual([]);
    } finally {
      await databaseClient.end();
    }
  });

  test('runs ANALYZE of one table', async () => {
    await expect(executeSql('ANALYZE attr_cols')).resolves.toBe('No results');
  });

  test('puts pg_catalog first once and does not grow the path on a reused connection', async () => {
    const read = `SELECT current_setting('search_path') AS v`;
    const expected = '[{"v":"pg_catalog, public, pg_catalog"}]';
    await expect(executeSql(read)).resolves.toBe(expected);
    await expect(executeSql(read)).resolves.toBe(expected);
    await expect(executeSql(read)).resolves.toBe(expected);
  });
});
