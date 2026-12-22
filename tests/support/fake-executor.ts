import pg from 'pg';
import { vi } from 'vitest';

import type { QueryExecutor, SqlExecutor } from '../../src/sql/safe-sql.ts';
import type { QueryOptions, ResultSet, Row, Table } from '../../src/sql/sql-driver.ts';
import { databaseError } from './fake-pool.ts';

/** Rows, a full result set (to express columns with zero rows), or `undefined` for a statement with no result set. */
export type FakeResult = Row[] | ResultSet | undefined;
export type RowHandler = (query: string, params?: readonly unknown[] | null) => FakeResult | Promise<FakeResult>;

function toResultSet(result: FakeResult): ResultSet {
  if (result === undefined) {
    return { columns: [], rows: [] };
  }
  if (Array.isArray(result)) {
    return { columns: Object.keys(result[0] ?? {}), rows: result };
  }
  return result;
}

/** The query text of every call an `executeResultSet` spy received, in order. */
export function sentQueries(executeResultSet: {
  mock: { calls: readonly (readonly [string, ...unknown[]])[] };
}): string[] {
  return executeResultSet.mock.calls.map(([query]) => query);
}

/**
 * An executor whose `executeResultSet` and `executeTable` are spies answering through `handler`. Its `transaction` runs
 * the body on the same executor and is not a spy. `parameterTypes` is a spy that answers through the option of that name,
 * and without it fails as Postgres does for a parameter it cannot type.
 */
export function fakeExecutor(handler: RowHandler, options: Partial<Pick<SqlExecutor, 'parameterTypes'>> = {}) {
  const executeResultSet = vi.fn(
    async (query: string, params?: readonly unknown[] | null, _options?: QueryOptions): Promise<ResultSet> =>
      toResultSet(await handler(query, params))
  );
  const executeTable = vi.fn(async (query: string, _options?: QueryOptions): Promise<Table> => {
    const { columns, rows } = toResultSet(await handler(query, null));
    return {
      columns: columns.map((name) => ({ name, typeOid: pg.types.builtins.TEXT })),
      rows: rows.map((row) => columns.map((name) => row[name])),
      hasResultSet: columns.length > 0 || rows.length > 0,
    };
  });
  // A Mock would lose the generic signature of `transaction`.
  const transaction = async <R>(fn: (tx: QueryExecutor) => Promise<R>): Promise<R> => await fn(executor);
  const parameterTypes = vi.fn(
    options.parameterTypes ??
      (() => Promise.reject(databaseError('could not determine data type of parameter $1', '42P18')))
  );
  const executor = { executeResultSet, executeTable, transaction, parameterTypes } satisfies SqlExecutor;
  return executor;
}
