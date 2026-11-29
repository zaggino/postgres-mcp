import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SqlExecutor } from '../../../src/sql/safe-sql.ts';
import type { Row } from '../../../src/sql/sql-driver.ts';
import { TopQueriesCalc } from '../../../src/top-queries/top-queries-calc.ts';
import { fakeExecutor } from '../../support/fake-executor.ts';

const extensionUtils = vi.hoisted(() => ({
  requirePgStatStatements: vi.fn(),
}));

vi.mock('../../../src/sql/extension-utils.ts', () => extensionUtils);

type ExecuteResultSet = SqlExecutor['executeResultSet'];

function row(cells: Row): Row {
  return cells;
}

function createDriver(): {
  driver: SqlExecutor;
  executeResultSet: ReturnType<typeof vi.fn<ExecuteResultSet>>;
} {
  const [total, mean] = ['total_exec_time', 'mean_exec_time'];
  const driver = fakeExecutor((query) =>
    query.includes('pg_stat_statements')
      ? [
          row({
            query: 'SELECT * FROM users',
            calls: 100,
            [total]: 1000,
            [mean]: 10,
            rows: 1000,
          }),
          row({
            query: 'SELECT * FROM orders',
            calls: 50,
            [total]: 750,
            [mean]: 15,
            rows: 500,
          }),
          row({
            query: 'SELECT * FROM products',
            calls: 200,
            [total]: 500,
            [mean]: 2.5,
            rows: 2000,
          }),
        ]
      : undefined
  );
  return { driver, executeResultSet: driver.executeResultSet };
}

function executedQuery(executeResultSet: ReturnType<typeof vi.fn<ExecuteResultSet>>): string {
  return String(executeResultSet.mock.lastCall?.[0]);
}

describe(TopQueriesCalc, () => {
  beforeEach(() => {
    vi.clearAllMocks();
    extensionUtils.requirePgStatStatements.mockResolvedValue(undefined);
  });

  it('sorts by total_exec_time when sorting by total', async () => {
    const { driver, executeResultSet } = createDriver();

    const result = await new TopQueriesCalc(driver).getTopQueriesByTime(3, 'total');

    expect(result).toContain('Top 3 slowest queries by total execution time');
    expect(result).toContain('SELECT * FROM users');
    expect(executedQuery(executeResultSet)).toContain('total_exec_time');
    expect(executedQuery(executeResultSet)).toContain('ORDER BY total_exec_time DESC');
  });

  it('sorts by mean_exec_time when sorting by mean', async () => {
    const { driver, executeResultSet } = createDriver();

    const result = await new TopQueriesCalc(driver).getTopQueriesByTime(3, 'mean');

    expect(result).toContain('Top 3 slowest queries by mean execution time per call');
    expect(result).toContain('SELECT * FROM orders');
    expect(executedQuery(executeResultSet)).toContain('mean_exec_time');
    expect(executedQuery(executeResultSet)).toContain('ORDER BY mean_exec_time DESC');
  });

  it('writes a call count above 2^53 exactly and a NaN time as a string', async () => {
    const driver = fakeExecutor((query) =>
      query.includes('pg_stat_statements')
        ? [
            row({
              query: 'SELECT 1',
              calls: 9_007_199_254_740_993n,
              total_exec_time: 1,
              mean_exec_time: Number.NaN,
              rows: 1,
            }),
          ]
        : undefined
    );

    const result = await new TopQueriesCalc(driver).getTopQueriesByTime(1);

    expect(result).toContain('"calls":9007199254740993');
    expect(result).toContain('"mean_exec_time":"NaN"');
  });

  it('applies the given threshold to every resource fraction', async () => {
    const { driver, executeResultSet } = createDriver();

    await new TopQueriesCalc(driver).getTopResourceQueries(0.25);

    const query = executedQuery(executeResultSet);
    expect(query.match(/_frac > 0\.25/gu)).toHaveLength(5);
  });

  it('uses the pg_stat_statements v2 columns and wal_bytes in resource queries', async () => {
    const { driver, executeResultSet } = createDriver();

    await new TopQueriesCalc(driver).getTopResourceQueries(0.05);

    const query = executedQuery(executeResultSet);
    expect(query).toContain('stddev_exec_time');
    expect(query).toContain('total_exec_time');
    expect(query).toContain('mean_exec_time');
    expect(query).toContain('wal_bytes');
  });
});
