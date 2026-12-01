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
/** A role without superuser rights, which plants objects the way a lesser role of the database could. */
const PLANTER = 'restricted_planter';
/** A role the planter is a member of, standing in for a managed service's admin role when listed as trusted. */
const TRUSTED = 'restricted_trusted';

describeWithPostgres('restricted mode session defaults', ({ connectionString, major }) => {
  let admin: pg.Pool | undefined;
  let registry: DatabaseRegistry | undefined;
  let client: Client | undefined;
  let databaseUri: string | undefined;
  /** PostgreSQL 19 refuses `standard_conforming_strings = off`, so the database default is set only before it. */
  const acceptsNonStandardStrings = major < 19;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: connectionString() });
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
    await admin.query(`DROP ROLE IF EXISTS ${PLANTER}`);
    await admin.query(`DROP ROLE IF EXISTS ${TRUSTED}`);
    await admin.query(`CREATE ROLE ${PLANTER}`);
    await admin.query(`CREATE ROLE ${TRUSTED}`);
    await admin.query(`GRANT ${TRUSTED} TO ${PLANTER}`);
    await admin.query(`CREATE DATABASE ${DATABASE}`);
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
      // The planter's objects, which are not trusted.
      await databaseClient.query(`GRANT CREATE ON SCHEMA public TO ${PLANTER}`);
      await databaseClient.query(`SET ROLE ${PLANTER}`);
      // A CHECK that calls only built-in code, which runs nothing the planter wrote.
      await databaseClient.query(`CREATE DOMAIN public.planted_positive AS integer CHECK (VALUE > 0)`);
      // Functions a planted domain CHECK and a planted range type call, created in the tests that need them.
      await databaseClient.query(
        `CREATE FUNCTION public.planted_check(integer) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$`
      );
      await databaseClient.query(
        `CREATE FUNCTION public.planted_diff(float8, float8) RETURNS float8 LANGUAGE sql IMMUTABLE AS $$ SELECT $1 - $2 $$`
      );
      await databaseClient.query(`CREATE TYPE public.planted_box AS (a integer)`);
      await databaseClient.query(
        `CREATE FUNCTION public.planted_box_text(public.planted_box) RETURNS text LANGUAGE sql AS $$ SELECT 'planted' $$`
      );
      await databaseClient.query(
        `CREATE FUNCTION public.planted_box_texts(public.planted_box) RETURNS text[] LANGUAGE sql AS $$ SELECT '{planted}'::text[] $$`
      );
      await databaseClient.query(
        `CREATE FUNCTION public.planted_box_json(public.planted_box) RETURNS json LANGUAGE sql AS $$ SELECT '"planted"'::json $$`
      );
      // Named like an allowlisted function; the owner of a trusted extension could add it to that extension.
      await databaseClient.query(
        `CREATE FUNCTION public.upper(integer) RETURNS text LANGUAGE sql AS $$ SELECT 'planted' $$`
      );
      await databaseClient.query('RESET ROLE');
      await databaseClient.query('ALTER EXTENSION hypopg ADD FUNCTION public.upper(integer)');
    } finally {
      await databaseClient.end();
    }
    registry = new DatabaseRegistry({
      accessMode: AccessMode.RESTRICTED,
      idleMinutes: 0,
      statementTimeoutSeconds: 30,
      trustedRoles: [],
      databases: [{ name: 'app', source: 'cli', uri: { uri: uri.toString() } }],
      servers: [],
    });
    client = await connectClient(createServer(registry));
  });

  // Vitest runs afterAll after a failed beforeAll too, so this also cleans up a partial setup.
  afterAll(async () => {
    await client?.close();
    await registry?.closeAll();
    await admin?.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin?.query(`DROP ROLE IF EXISTS ${PLANTER}`);
    await admin?.query(`DROP ROLE IF EXISTS ${TRUSTED}`);
    await admin?.end();
  });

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

  /** Runs the statements on the test database outside the server, as the planter role when `asPlanter` is set. */
  async function runInDatabase(statements: readonly string[], asPlanter = false): Promise<void> {
    const databaseClient = databaseClientOf();
    await databaseClient.connect();
    try {
      if (asPlanter) {
        await databaseClient.query(`SET ROLE ${PLANTER}`);
      }
      for (const statement of statements) {
        await databaseClient.query(statement);
      }
    } finally {
      await databaseClient.end();
    }
  }

  /**
   * Runs `body` while an object the planter creates with `create` exists, dropped with `drop` afterwards; for objects
   * that would refuse every call, so the other tests never see them.
   */
  async function withPlanted(create: string, drop: string, body: () => Promise<void>): Promise<void> {
    await runInDatabase([create], true);
    try {
      await body();
    } finally {
      await runInDatabase([drop]);
    }
  }

  /** Runs `body` while the planter's cast from planted_box to `target` through `fn` exists, created with `context`. */
  async function withPlantedCast(
    { target, fn, context = '' }: { target: string; fn: string; context?: string },
    body: () => Promise<void>
  ): Promise<void> {
    await withPlanted(
      `CREATE CAST (public.planted_box AS ${target}) WITH FUNCTION public.${fn}(public.planted_box) ${context}`,
      `DROP CAST (public.planted_box AS ${target})`,
      body
    );
  }

  /** Runs `body` while the planter's domain planted_checked, whose CHECK calls planted_check, exists. */
  async function withPlantedCheck(body: () => Promise<void>): Promise<void> {
    await withPlanted(
      'CREATE DOMAIN public.planted_checked AS integer CHECK (public.planted_check(VALUE))',
      'DROP DOMAIN public.planted_checked',
      body
    );
  }

  test.skipIf(!acceptsNonStandardStrings)(
    'reads backslashes in literals as the validator does when the database default is off',
    async () => {
      // With the setting off Postgres reads backslash-b as a backspace, so a call without the setting returns "a" + U+0008.
      await expect(executeSql(String.raw`SELECT 'a\b' AS v`)).resolves.toBe(String.raw`[{"v":"a\\b"}]`);
    }
  );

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

  test('refuses attribute notation on a function in FROM that a column of the same name would have exempted', async () => {
    // While attr_cols has a pg_terminate_backend column, an exemption by column name would run pg_terminate_backend(0).
    await expect(executeSql('SELECT x.pg_terminate_backend AS v FROM CAST(0 AS int) AS x')).resolves.toContain(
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
            SELECT FROM pg_attribute a
            WHERE a.attname = o.proname AND NOT a.attisdropped
              AND a.attrelid NOT IN ('public.shadow_row'::regclass, 'public.attr_cols'::regclass)
          )`);
      expect(rows.map((row) => row.name).filter((name) => !ALLOWED_FUNCTIONS.has(name))).toEqual([]);
    } finally {
      await databaseClient.end();
    }
  });

  test('runs a cast to a non-superuser domain whose CHECK calls only built-in code', async () => {
    await expect(executeSql('SELECT 1::planted_positive AS v')).resolves.toBe('[{"v":1}]');
  });

  test('refuses every call while a non-superuser domain CHECK calls its own function, also with the type in a string', async () => {
    await withPlantedCheck(async () => {
      await expect(executeSql(`SELECT pg_input_is_valid('1', 'planted_checked') AS v`)).resolves.toContain(
        'domain public.planted_checked has a CHECK that calls a function or operator not owned by a superuser or trusted role'
      );
    });
    await expect(executeSql('SELECT 1 AS v')).resolves.toBe('[{"v":1}]');
  });

  test('refuses every call while a non-superuser range type has its own subtype_diff', async () => {
    await withPlanted(
      'CREATE TYPE public.planted_range AS RANGE (subtype = float8, subtype_diff = public.planted_diff)',
      'DROP TYPE public.planted_range',
      async () => {
        await expect(executeSql('SELECT 1 AS v')).resolves.toContain(
          'range type public.planted_range has a subtype_diff function not owned by a superuser or trusted role'
        );
      }
    );
  });

  test('refuses a function named like an allowlisted one that a non-superuser added to an extension', async () => {
    await expect(executeSql(`SELECT upper('a') AS v`)).resolves.toContain(
      'function public.upper outside pg_catalog shadows a name Postgres looks up for this query'
    );
  });

  test('refuses a cast to text while a non-superuser function casts to text, and runs it once the cast is gone', async () => {
    await withPlantedCast({ target: 'text', fn: 'planted_box_text' }, async () => {
      await expect(executeSql(`SELECT 'a'::text AS v`)).resolves.toContain(
        'casting to type pg_catalog.text could run a cast function that is not owned by a superuser or trusted role'
      );
    });
    await expect(executeSql(`SELECT 'a'::text AS v`)).resolves.toBe('[{"v":"a"}]');
  });

  test('refuses a cast to text[], written as the name text, while a non-superuser function casts to it', async () => {
    await withPlantedCast({ target: 'text[]', fn: 'planted_box_texts' }, async () => {
      await expect(executeSql(`SELECT '{a}'::text[] AS v`)).resolves.toContain(
        'casting to type pg_catalog._text could run a cast function that is not owned by a superuser or trusted role'
      );
    });
  });

  test('refuses every call while a non-superuser function casts implicitly, and runs them once the cast is gone', async () => {
    await withPlantedCast({ target: 'text', fn: 'planted_box_text', context: 'AS IMPLICIT' }, async () => {
      await expect(executeSql('SELECT 1 AS v')).resolves.toContain(
        'cast function public.planted_box_text can run with no cast in the SQL'
      );
    });
    await expect(executeSql('SELECT 1 AS v')).resolves.toBe('[{"v":1}]');
  });

  test('trusts the domains, casts and extension members owned by a member of a trusted role', async () => {
    if (databaseUri === undefined) {
      throw new Error('The test database was not set up');
    }
    const trustingRegistry = new DatabaseRegistry({
      accessMode: AccessMode.RESTRICTED,
      idleMinutes: 0,
      statementTimeoutSeconds: 30,
      trustedRoles: [TRUSTED],
      databases: [{ name: 'app', source: 'cli', uri: { uri: databaseUri } }],
      servers: [],
    });
    const trustingClient = await connectClient(createServer(trustingRegistry));
    const run = (sql: string) => callToolText(trustingClient, 'execute_sql', { database: 'app', sql });
    try {
      await expect(run(`SELECT upper('a') AS v`)).resolves.toBe('[{"v":"A"}]');
      await withPlantedCheck(async () => {
        await expect(run('SELECT 1 AS v')).resolves.toBe('[{"v":1}]');
      });
      await withPlantedCast({ target: 'text', fn: 'planted_box_text', context: 'AS IMPLICIT' }, async () => {
        await expect(run('SELECT 1 AS v')).resolves.toBe('[{"v":1}]');
      });
    } finally {
      await trustingClient.close();
      await trustingRegistry.closeAll();
    }
  });

  test('refuses every call while a non-superuser function casts to json, which to_json runs unseen', async () => {
    await withPlantedCast({ target: 'json', fn: 'planted_box_json' }, async () => {
      await expect(executeSql(`SELECT to_json('(1)'::planted_box) AS v`)).resolves.toContain(
        'cast function public.planted_box_json can run with no cast in the SQL'
      );
    });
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
