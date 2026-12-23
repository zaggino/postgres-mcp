import { afterEach, expect, test, vi } from 'vitest';

import { DatabaseHealthTool } from '../../../src/database-health/database-health.ts';
import { QueryCancelledError, QueryTimeoutError } from '../../../src/sql/sql-driver.ts';
import { fakeExecutor } from '../../support/fake-executor.ts';
import { databaseError } from '../../support/fake-pool.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

test('a failing check reports its error on its own line and the other checks still run', async () => {
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const executor = fakeExecutor((query) => {
    if (query.includes('pg_stat_activity')) {
      throw databaseError('permission denied for pg_stat_activity', '42501');
    }
    return [{ rate: '0.99' }];
  });

  const report = await new DatabaseHealthTool(executor).health('connection,buffer');

  expect(report).toBe(
    'Connection health: Error: permission denied for pg_stat_activity\n' +
      'Buffer health for indexes: Index cache hit rate: 99.0% (above 95.0% threshold)\n' +
      'Buffer health for tables: Table cache hit rate: 99.0% (above 95.0% threshold)\n'
  );
  expect(stderr).toHaveBeenCalledWith(
    'WARNING: Health check "Connection health" failed: permission denied for pg_stat_activity\n'
  );
});

test('a check that times out is logged at ERROR', async () => {
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const executor = fakeExecutor((query) => {
    if (query.includes('pg_stat_activity')) {
      throw new QueryTimeoutError(30);
    }
    return [];
  });

  await new DatabaseHealthTool(executor).health('connection');

  expect(stderr).toHaveBeenCalledWith(
    'ERROR: Health check "Connection health" failed: Query execution timed out after 30 seconds. Consider simplifying your query or increasing the timeout.\n'
  );
});

test('a connection failure aborts the report after one attempt instead of repeating per check', async () => {
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const executor = fakeExecutor(() => {
    throw new Error('socket hang up');
  });

  await expect(new DatabaseHealthTool(executor).health('all')).rejects.toThrow('socket hang up');
  expect(executor.executeResultSet).toHaveBeenCalledOnce();
});

test('a cancelled call stops the whole report', async () => {
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const executor = fakeExecutor(() => {
    throw new QueryCancelledError();
  });

  await expect(new DatabaseHealthTool(executor).health('connection,buffer')).rejects.toBeInstanceOf(
    QueryCancelledError
  );
});
