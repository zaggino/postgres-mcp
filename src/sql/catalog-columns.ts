import { errorMessage } from '../errors.ts';
import { log } from '../log.ts';
import * as cell from './cells.ts';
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

/** Adds `column` to the set of `table` in a by-table column map. */
export function addColumn(columns: Map<string, Set<string>>, table: string, column: string): void {
  let set = columns.get(table);
  if (!set) {
    set = new Set<string>();
    columns.set(table, set);
  }
  set.add(column);
}

/** The union of column maps, by table. */
export function mergeColumns(maps: readonly ReadonlyMap<string, ReadonlySet<string>>[]): Map<string, Set<string>> {
  const merged = new Map<string, Set<string>>();
  for (const columns of maps) {
    for (const [table, cols] of columns) {
      for (const col of cols) {
        addColumn(merged, table, col);
      }
    }
  }
  return merged;
}

/** The tables of one query level an unqualified column could belong to. */
export interface CandidateScope {
  readonly tables: readonly string[];
  /** The level also reads a derived table or a CTE, whose output columns the catalog does not know. */
  readonly opaque: boolean;
}

/**
 * An unqualified column and the scopes of the query levels around it, innermost first: the first level with a table
 * that has the column owns it, as in Postgres. The catalog says which.
 */
export interface UnresolvedColumn {
  readonly column: string;
  readonly scopes: readonly CandidateScope[];
}

/** Columns found in a statement: the qualified ones by table, and the unqualified ones the catalog places. */
export interface FoundColumns {
  readonly columns: ReadonlyMap<string, ReadonlySet<string>>;
  readonly unresolved: readonly UnresolvedColumn[];
}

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
   * The found `columns` plus each unresolved column added to the tables that own it (`owners`).
   */
  async resolve({ columns, unresolved }: FoundColumns): Promise<Map<string, Set<string>>> {
    const resolved = new Map<string, Set<string>>();
    for (const [table, names] of columns) {
      for (const name of names) {
        addColumn(resolved, table, name);
      }
    }
    if (unresolved.length === 0) {
      return resolved;
    }

    await this.load(new Set(unresolved.flatMap((entry) => entry.scopes.flatMap((scope) => scope.tables))));
    for (const { column, scopes } of unresolved) {
      for (const table of this.owners(column, scopes)) {
        addColumn(resolved, table, column);
      }
    }
    return resolved;
  }

  /**
   * The tables of the innermost scope where the catalog shows `column`. A scope where no table has it ends the search
   * when something in it may produce the column: the one table whose columns are unknown (not visible to the catalog,
   * or the read failed) then gets it, even beside a derived table that may be the real owner, and with several such
   * tables, or a derived table or CTE, nothing does (an output column of a derived table, say). Otherwise the search
   * goes on to the enclosing scope.
   */
  private owners(column: string, scopes: readonly CandidateScope[]): readonly string[] {
    for (const { tables, opaque } of scopes) {
      const known = tables.filter((table) => this.cache.get(table)?.has(column));
      if (known.length > 0) {
        return known;
      }
      const unknown = tables.filter((table) => !this.cache.get(table));
      if (unknown.length === 1) {
        return unknown;
      }
      if (unknown.length > 0 || opaque) {
        return [];
      }
    }
    return [];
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
