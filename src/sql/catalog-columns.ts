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

  constructor(executor: SqlExecutor) {
    this.executor = executor;
  }

  /**
   * The `columns` map plus each unresolved column added to every candidate table that has it. A column no candidate
   * table has (an output column of a derived table, say) is dropped. When the catalog cannot be read, a column whose
   * scope has one table goes to it and one with several tables is dropped.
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

    const loaded = await this.load(new Set(unresolved.flatMap((entry) => entry.tables)));
    for (const { column, tables } of unresolved) {
      if (loaded) {
        for (const table of tables) {
          if (this.cache.get(table)?.has(column)) {
            addColumn(resolved, table, column);
          }
        }
      } else if (tables.length === 1 && tables[0] !== undefined) {
        addColumn(resolved, tables[0], column);
      }
    }
    return resolved;
  }

  /** Reads the columns of the tables not cached yet in one query; false when that query failed. */
  private async load(tables: ReadonlySet<string>): Promise<boolean> {
    const missing = [...tables].filter((table) => !this.cache.has(table));
    if (missing.length === 0) {
      return true;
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
      return true;
    } catch (error) {
      log('WARNING', `Error reading the columns of ${missing.join(', ')} from the catalog: ${errorMessage(error)}`);
      return false;
    }
  }
}
