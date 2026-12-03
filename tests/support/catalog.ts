import type { SqlExecutor } from '../../src/sql/safe-sql.ts';
import type { FakeResult, RowHandler } from './fake-executor.ts';
import { fakeExecutor } from './fake-executor.ts';

/** Whether a query is the `CatalogColumns` lookup of table columns. */
export function isCatalogQuery(query: string): boolean {
  return query.includes('pg_catalog.pg_attribute');
}

/** The rows `CatalogColumns` reads for a catalog of `table -> columns`; `canonical` maps a written name to its canonical one. */
export function catalogRows(
  catalog: Readonly<Record<string, readonly string[]>>,
  canonical: Readonly<Record<string, string>> = {}
): FakeResult {
  return Object.entries(catalog).flatMap(([table, columns]) =>
    columns.map((column) => ({ table_name: table, canonical: canonical[table] ?? table, column_name: column }))
  );
}

/** An executor that answers the column lookup from `catalog` and every other query through `otherwise`. */
export function catalogExecutor(
  catalog: Readonly<Record<string, readonly string[]>>,
  otherwise: RowHandler = () => [],
  canonical: Readonly<Record<string, string>> = {}
): SqlExecutor & ReturnType<typeof fakeExecutor> {
  return fakeExecutor((query, params) =>
    isCatalogQuery(query) ? catalogRows(catalog, canonical) : otherwise(query, params)
  );
}
