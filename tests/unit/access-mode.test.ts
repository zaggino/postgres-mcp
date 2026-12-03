import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Shutdown } from '../../src/main.ts';
import { main } from '../../src/main.ts';
import { AccessMode, getSqlDriver } from '../../src/sql/driver-factory.ts';
import { SafeSqlDriver } from '../../src/sql/safe-sql.ts';
import { DbConnPool, SqlDriver } from '../../src/sql/sql-driver.ts';
import { connectClient } from '../support/mcp-client.ts';
import { stubTransports } from '../support/transports.ts';

const started: Shutdown[] = [];

afterEach(() => {
  for (const shutdown of started.splice(0)) {
    shutdown.removeSignalHandlers();
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe(getSqlDriver, () => {
  it.each([
    [AccessMode.UNRESTRICTED, SqlDriver],
    [AccessMode.RESTRICTED, SafeSqlDriver],
  ])('returns the driver for %s mode', (accessMode, expectedType) => {
    const driver = getSqlDriver(accessMode, new DbConnPool(), { statementTimeoutSeconds: 0, trustedRoles: [] });

    expect(driver).toBeInstanceOf(expectedType);
  });
});

describe('command line access mode', () => {
  it('--access-mode=restricted serves the read-only execute_sql tool', async () => {
    vi.stubEnv('MCP_APP_DATABASE_URI', 'postgresql://user:password@localhost/db');
    const transports = stubTransports();

    started.push(await main(['--database=app', '--access-mode=restricted'], transports));

    const factory = transports.stdio.mock.calls[0]?.[0];
    if (!factory) {
      throw new Error('stdio was not called');
    }
    const client = await connectClient(factory());
    const { tools } = await client.listTools();
    const executeSql = tools.find((tool) => tool.name === 'execute_sql');
    expect(executeSql?.description).toBe('Execute a read-only SQL query');
    expect(executeSql?.annotations?.readOnlyHint).toBe(true);
  });
});
