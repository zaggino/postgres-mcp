import { errorMessage } from '../errors.ts';
import { log } from '../log.ts';
import * as cell from './cells.ts';
import type { UnresolvedColumn } from './column-collector.ts';
import { addColumn } from './column-collector.ts';
import type { SqlExecutor } from './safe-sql.ts';
import { SafeSqlDriver } from './safe-sql.ts';

/** SQL text written by this module, not read from the database. */
type Sql = string;

const COLUMNS_QUERY: Sql = `
  SELECT c.relname AS table_name, a.attname AS column_name
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
  WHERE c.relname = ANY({}) AND a.attnum > 0 AND NOT a.attisdropped AND pg_catalog.pg_table_is_visible(c.oid)
`;

/**
 * Resolves the unqualified columns a collector could not place, against the columns the catalog says each candidate
 * table has. A table's columns are read once per instance.
 */
export class CatalogColumns {
  private readonly executor: SqlExecutor;
  /** Table name to its column names; null when the catalog has no such visible table. */
  private readonly cache = new Map<string, Set<string> | null>();
  /** Set once a read failed; the catalog is not queried again by this instance. */
  private failed = false;

  constructor(executor: SqlExecutor) {
    this.executor = executor;
  }

  /**
   * The `columns` map plus each unresolved column added to every candidate table that has it. A column no candidate
   * table has (an output column of a derived table, say) is dropped, unless exactly one candidate has unknown columns
   * (a table the catalog does not show, or a catalog that cannot be read): it gets the column.
   */
  async resolve(
    columns: ReadonlyMap<string, ReadonlySet<string>>,
    unresolved: readonly UnresolvedColumn[]
  ): Promise<Map<string, Set<string>>> {
    const resolved = new Map<string, Set<string>>();
    for (const [table, names] of columns) {
      for (const name of names) {
        addColumn(resolved, table, name);
      }
    }
    if (unresolved.length === 0) {
      return resolved;
    }

    await this.load(new Set(unresolved.flatMap((entry) => entry.tables)));
    for (const { column, tables } of unresolved) {
      for (const table of this.owners(column, tables)) {
        addColumn(resolved, table, column);
      }
    }
    return resolved;
  }

  /**
   * The candidates that have `column` according to the catalog. When none does, the one candidate whose columns are
   * unknown (not visible to the catalog, or the read failed), if there is exactly one.
   */
  private owners(column: string, candidates: readonly string[]): string[] {
    const known = candidates.filter((table) => this.cache.get(table)?.has(column));
    if (known.length > 0) {
      return known;
    }
    const unknown = candidates.filter((table) => !this.cache.get(table));
    return unknown.length === 1 ? unknown : [];
  }

  /** Reads the columns of the tables not cached yet in one query; a failed query is remembered. */
  private async load(tables: ReadonlySet<string>): Promise<void> {
    const missing = [...tables].filter((table) => !this.cache.has(table));
    if (missing.length === 0 || this.failed) {
      return;
    }
    try {
      const rows = await SafeSqlDriver.executeParamQuery(this.executor, COLUMNS_QUERY, [missing]);
      const found = new Map<string, Set<string>>();
      for (const row of rows) {
        addColumn(found, cell.text(row, 'table_name'), cell.text(row, 'column_name'));
      }
      for (const table of missing) {
        this.cache.set(table, found.get(table) ?? null);
      }
    } catch (error) {
      log(
        'WARNING',
        `Error reading the columns of ${JSON.stringify(missing)} from the catalog: ${errorMessage(error)}`
      );
      this.failed = true;
    }
  }
}
