import type { SqlExecutor } from '../../src/sql/safe-sql.ts';
import type { FakeResult, RowHandler } from './fake-executor.ts';
import { fakeExecutor } from './fake-executor.ts';

/** Whether a query is the `CatalogColumns` lookup of table columns. */
export function isCatalogQuery(query: string): boolean {
  return query.includes('pg_catalog.parse_ident');
}

/** What the fake catalog says besides the columns: `canonical` maps a written name to its canonical one. */
interface CatalogOptions {
  readonly canonical?: Readonly<Record<string, string>>;
  /** The schema of each table by written name; `public` for the others. */
  readonly schemas?: Readonly<Record<string, string>>;
  readonly parameterTypes?: SqlExecutor['parameterTypes'];
}

/** The oid of the first table of a fake catalog; the others follow in order. */
export const FIRST_OID = 16_384;

/** The relname of a written table name: its last part, unquoted. */
function relnameOf(table: string): string {
  return (table.split('.').at(-1) ?? table).replaceAll('"', '');
}

/** The rows `CatalogColumns` reads for a catalog of `table -> columns`. */
export function catalogRows(
  catalog: Readonly<Record<string, readonly string[]>>,
  { canonical = {}, schemas = {} }: CatalogOptions = {}
): FakeResult {
  return Object.entries(catalog).flatMap(([table, columns], index) =>
    columns.map((column) => ({
      table_name: table,
      oid: FIRST_OID + index,
      canonical: canonical[table] ?? table,
      schema_name: schemas[table] ?? 'public',
      relname: relnameOf(table),
      column_name: column,
    }))
  );
}

/** An executor that answers the column lookup from `catalog` and every other query through `otherwise`. */
export function catalogExecutor(
  catalog: Readonly<Record<string, readonly string[]>>,
  otherwise: RowHandler = () => [],
  options: CatalogOptions = {}
): SqlExecutor & ReturnType<typeof fakeExecutor> {
  const { parameterTypes } = options;
  return fakeExecutor(
    (query, params) => (isCatalogQuery(query) ? catalogRows(catalog, options) : otherwise(query, params)),
    parameterTypes ? { parameterTypes } : {}
  );
}
