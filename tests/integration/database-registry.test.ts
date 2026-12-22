import { afterAll, beforeAll, expect, test } from 'vitest';

import { DatabaseRegistry } from '../../src/database-registry.ts';
import { AccessMode, defaultStatementTimeoutSeconds } from '../../src/sql/driver-factory.ts';
import { queryRows } from '../../src/sql/safe-sql.ts';
import { defaultPoolFactory } from '../../src/sql/sql-driver.ts';
import { describeWithPostgres } from '../support/postgres.ts';

/** `mcp_disc_a%2Fb%3Fc%23d` is the database a half-decoded URL for `mcp_disc_a/b?c#d` would reach. */
const DATABASES = ['mcp_disc_a', 'mcp_disc_a%2Fb%3Fc%23d', 'mcp_disc_a/b?c#d', 'mcp_disc_b', 'mcp_disc_noconn'];

/** Runs statements outside a transaction; CREATE and DROP DATABASE cannot run inside one. */
async function runAdmin(connectionString: string, statements: string[]): Promise<void> {
  const pool = defaultPoolFactory(connectionString);
  const client = await pool.connect();
  try {
    for (const statement of statements) {
      await client.query(statement);
    }
  } finally {
    client.release();
    await pool.end();
  }
}

describeWithPostgres('DatabaseRegistry discovery', ({ connectionString }) => {
  let registry: DatabaseRegistry;

  beforeAll(async () => {
    await runAdmin(connectionString(), [
      ...DATABASES.flatMap((name) => [`DROP DATABASE IF EXISTS "${name}"`, `CREATE DATABASE "${name}"`]),
      'ALTER DATABASE "mcp_disc_noconn" ALLOW_CONNECTIONS false',
    ]);
    registry = new DatabaseRegistry({
      accessMode: AccessMode.RESTRICTED,
      idleMinutes: 10,
      statementTimeoutSeconds: defaultStatementTimeoutSeconds(AccessMode.RESTRICTED),
      trustedRoles: [],
      databases: [],
      servers: [
        {
          uri: { uri: connectionString(), label: new URL(connectionString()).host },
          prefix: 'x-',
          include: ['mcp_disc_*'],
          exclude: [],
        },
      ],
    });
  });

  afterAll(async () => {
    await registry.closeAll();
    await runAdmin(
      connectionString(),
      DATABASES.flatMap((name) => [
        `ALTER DATABASE "${name}" ALLOW_CONNECTIONS true`,
        `DROP DATABASE IF EXISTS "${name}"`,
      ])
    );
  });

  test('lists databases that allow connections and connects to each by its prefixed name', async () => {
    const { servers } = await registry.list();
    expect(servers?.[0]?.databases).toEqual([
      'x-mcp_disc_a',
      'x-mcp_disc_a%2Fb%3Fc%23d',
      'x-mcp_disc_a/b?c#d',
      'x-mcp_disc_b',
    ]);

    const rows = await registry.use('x-mcp_disc_a', (driver) => queryRows(driver, 'SELECT current_database() AS db'));
    expect(rows[0]?.db).toBe('mcp_disc_a');
  });

  test('connects to a discovered database whose name holds reserved URL characters', async () => {
    const rows = await registry.use('x-mcp_disc_a/b?c#d', (driver) =>
      queryRows(driver, 'SELECT current_database() AS db')
    );

    expect(rows[0]?.db).toBe('mcp_disc_a/b?c#d');
  });
});
