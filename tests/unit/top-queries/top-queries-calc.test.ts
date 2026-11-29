import type { vi } from 'vitest';
import { describe, expect, it } from 'vitest';

import type { SqlExecutor } from '../../../src/sql/safe-sql.ts';
import type { Row } from '../../../src/sql/sql-driver.ts';
import { TopQueriesCalc } from '../../../src/top-queries/top-queries-calc.ts';
import type { RowHandler } from '../../support/fake-executor.ts';
import { fakeExecutor } from '../../support/fake-executor.ts';

type ExecuteResultSet = SqlExecutor['executeResultSet'];

function row(cells: Row): Row {
  return cells;
}

/** Answers the extension check as installed, and every other query through `handler`. */
function withPgStatStatements(handler: RowHandler): RowHandler {
  return (query, params) =>
    query.includes('FROM pg_extension') ? [row({ extversion: '1.11' })] : handler(query, params);
}

function createDriver(): {
  driver: SqlExecutor;
  executeResultSet: ReturnType<typeof vi.fn<ExecuteResultSet>>;
} {
  const driver = fakeExecutor(
    withPgStatStatements((query) =>
      query.includes('pg_stat_statements')
        ? [
            row({
              query: 'SELECT * FROM users',
              calls: 100,
              total_exec_time: 1000,
              mean_exec_time: 10,
              rows: 1000,
            }),
            row({
              query: 'SELECT * FROM orders',
              calls: 50,
              total_exec_time: 750,
              mean_exec_time: 15,
              rows: 500,
            }),
            row({
              query: 'SELECT * FROM products',
              calls: 200,
              total_exec_time: 500,
              mean_exec_time: 2.5,
              rows: 2000,
            }),
          ]
        : undefined
    )
  );
  return { driver, executeResultSet: driver.executeResultSet };
}

function executedQuery(executeResultSet: ReturnType<typeof vi.fn<ExecuteResultSet>>): string {
  return String(executeResultSet.mock.lastCall?.[0]);
}

describe(TopQueriesCalc, () => {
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
    const driver = fakeExecutor(
      withPgStatStatements((query) =>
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
      )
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
});
