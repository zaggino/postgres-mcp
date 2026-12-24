import { afterEach, beforeEach, expect, test } from 'vitest';

import * as cell from '../../src/sql/cells.ts';
import { queryRows } from '../../src/sql/safe-sql.ts';
import { SqlDriver } from '../../src/sql/sql-driver.ts';
import { describeWithPostgres } from '../support/postgres.ts';

describeWithPostgres('session reset with a real database', (postgres) => {
  let sqlDriver: SqlDriver;

  beforeEach(() => {
    sqlDriver = new SqlDriver({ engineUrl: postgres.connectionString() });
  });

  afterEach(async () => {
    await sqlDriver.conn?.close();
  });

  test('session settings, temporary tables and advisory locks do not outlive the call', async () => {
    const first = cell.single(
      await queryRows(
        sqlDriver,
        `SET search_path = pg_catalog;
         CREATE TEMP TABLE leak ();
         SELECT pg_advisory_lock(42), pg_backend_pid() AS pid`
      )
    );

    const second = cell.single(
      await queryRows(
        sqlDriver,
        `SELECT pg_backend_pid() AS pid,
                current_setting('search_path') AS path,
                to_regclass('pg_temp.leak') AS leak,
                (SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()) AS locks`
      )
    );

    // The test only proves anything when both calls ran on the same backend.
    expect(cell.integer(second, 'pid')).toBe(cell.integer(first, 'pid'));
    expect(cell.text(second, 'path')).toBe('"$user", public');
    expect(second.leak).toBeNull();
    expect(cell.int8(second, 'locks')).toBe(0);
  });

  test('hypothetical and hidden indexes do not outlive the call, however hypopg was called', async () => {
    await queryRows(sqlDriver, 'CREATE EXTENSION IF NOT EXISTS hypopg');
    await queryRows(sqlDriver, 'DROP FUNCTION IF EXISTS session_reset_wrapper()');
    await queryRows(sqlDriver, 'DROP TABLE IF EXISTS session_reset_t');
    try {
      await queryRows(sqlDriver, 'CREATE TABLE session_reset_t (id int, val int)');
      await queryRows(sqlDriver, 'CREATE INDEX session_reset_t_idx ON session_reset_t (val)');
      await queryRows(
        sqlDriver,
        `CREATE FUNCTION session_reset_wrapper() RETURNS bigint LANGUAGE sql AS
         $$ SELECT count(*) FROM hypopg_create_index('CREATE INDEX ON session_reset_t (id)') $$`
      );

      const first = cell.single(
        await queryRows(
          sqlDriver,
          `SELECT session_reset_wrapper();
           SELECT hypopg_hide_index('session_reset_t_idx'::regclass);
           SELECT pg_backend_pid() AS pid`
        )
      );

      const second = cell.single(
        await queryRows(
          sqlDriver,
          `SELECT pg_backend_pid() AS pid,
                  (SELECT count(*) FROM hypopg_list_indexes) AS hypothetical,
                  (SELECT count(*) FROM hypopg_hidden_indexes()) AS hidden`
        )
      );

      expect(cell.integer(second, 'pid')).toBe(cell.integer(first, 'pid'));
      expect(cell.int8(second, 'hypothetical')).toBe(0);
      expect(cell.int8(second, 'hidden')).toBe(0);
    } finally {
      await queryRows(sqlDriver, 'DROP FUNCTION IF EXISTS session_reset_wrapper()');
      await queryRows(sqlDriver, 'DROP TABLE IF EXISTS session_reset_t');
    }
  });

  test('the reset does not load hypopg on a connection that has not used it', async () => {
    const first = cell.single(await queryRows(sqlDriver, 'SELECT pg_backend_pid() AS pid'));

    const second = cell.single(
      await queryRows(
        sqlDriver,
        `SELECT pg_backend_pid() AS pid,
                (SELECT count(*) FROM pg_extension WHERE extname = 'hypopg') AS installed,
                current_setting('hypopg.enabled', true) AS enabled`
      )
    );

    expect(cell.int8(second, 'installed')).toBe(1);
    expect(cell.integer(second, 'pid')).toBe(cell.integer(first, 'pid'));
    expect(second.enabled).toBeNull();
  });

  test('hypothetical indexes do not outlive the call when hypopg was installed after a reset found none', async () => {
    await queryRows(sqlDriver, 'DROP EXTENSION IF EXISTS hypopg');
    try {
      await queryRows(sqlDriver, 'CREATE TABLE session_reset_late (id int)');
      await queryRows(sqlDriver, 'CREATE EXTENSION hypopg');
      const first = cell.single(
        await queryRows(
          sqlDriver,
          `SELECT hypopg_create_index('CREATE INDEX ON session_reset_late (id)');
           SELECT pg_backend_pid() AS pid, (SELECT count(*) FROM hypopg_list_indexes) AS hypothetical`
        )
      );

      const second = cell.single(
        await queryRows(
          sqlDriver,
          'SELECT pg_backend_pid() AS pid, (SELECT count(*) FROM hypopg_list_indexes) AS hypothetical'
        )
      );

      expect(cell.int8(first, 'hypothetical')).toBe(1);
      expect(cell.integer(second, 'pid')).toBe(cell.integer(first, 'pid'));
      expect(cell.int8(second, 'hypothetical')).toBe(0);
    } finally {
      await queryRows(sqlDriver, 'DROP TABLE IF EXISTS session_reset_late');
      await queryRows(sqlDriver, 'CREATE EXTENSION IF NOT EXISTS hypopg');
    }
  });
});
