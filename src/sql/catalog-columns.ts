import { errorMessage } from '../errors.ts';
import { log } from '../log.ts';
import * as cell from './cells.ts';
import type { SqlExecutor } from './safe-sql.ts';
import { SafeSqlDriver } from './safe-sql.ts';

/** SQL text written by this module, not read from the database. */
type Sql = string;

/**
 * The columns of each name in `{}`, a `text[]` of table names as written in SQL. `to_regclass` resolves a name as
 * Postgres would for an unqualified or qualified reference, so a table outside the `search_path` is found by its
 * schema-qualified name. `canonical` is the name Postgres itself writes for the table: bare when it is on the
 * `search_path`, schema-qualified (and quoted where needed) otherwise. `column_name` is NULL for a table with no columns.
 */
const COLUMNS_QUERY: Sql = `
  SELECT t.name AS table_name, c.oid::pg_catalog.regclass::text AS canonical, a.attname AS column_name
  FROM pg_catalog.unnest({}::text[]) AS t(name)
  JOIN pg_catalog.pg_class c ON c.oid = pg_catalog.to_regclass(t.name)
  LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
`;

const PLAIN_NAME = /^[a-z_][a-z0-9_$]*$/u;

/**
 * A table name as written in SQL: each part stays bare when it is a plain lowercase identifier and is otherwise
 * double-quoted with embedded quotes doubled, joined with `.` when a schema is given. No keyword check is made, since
 * `to_regclass` accepts an unquoted keyword and a table the catalog resolves is keyed by its canonical regclass text
 * anyway. A table key is SQL name text that `to_regclass` accepts and that can be inlined as a relation name.
 */
export function writtenTableName(schema: string | undefined, relname: string): string {
  const part = (name: string): string => (PLAIN_NAME.test(name) ? name : `"${name.replaceAll('"', '""')}"`);
  return schema === undefined ? part(relname) : `${part(schema)}.${part(relname)}`;
}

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

/** What the catalog says about a table: its canonical name and its column names. */
interface TableInfo {
  readonly canonical: string;
  readonly columns: Set<string>;
}

/**
 * Resolves the tables a collector found, written as in the SQL (`writtenTableName`), to their canonical names
 * (`c.oid::regclass::text`), and places the unqualified columns it could not place against the columns the catalog says
 * each candidate table has. A table is read once per instance. A table the catalog cannot resolve keeps its written name.
 */
export class CatalogColumns {
  private readonly executor: SqlExecutor;
  /** Written table name to what the catalog says; null when it has no such table. */
  private readonly cache = new Map<string, TableInfo | null>();
  /** Set once a read failed; the catalog is not queried again by this instance. */
  private failed = false;

  constructor(executor: SqlExecutor) {
    this.executor = executor;
  }

  /** The canonical name of a written table name: its own when the catalog does not know the table or was not read. */
  canonicalName(written: string): string {
    return this.cache.get(written)?.canonical ?? written;
  }

  /**
   * The found `columns` plus each unresolved column added to the tables that own it (`owners`), keyed by canonical
   * table name: two spellings of one table share a key.
   */
  async resolve({ columns, unresolved }: FoundColumns): Promise<Map<string, Set<string>>> {
    await this.loadTables([
      ...columns.keys(),
      ...unresolved.flatMap((entry) => entry.scopes.flatMap((scope) => scope.tables)),
    ]);
    const resolved = new Map<string, Set<string>>();
    for (const [table, names] of columns) {
      for (const name of names) {
        addColumn(resolved, this.canonicalName(table), name);
      }
    }
    for (const { column, scopes } of unresolved) {
      for (const table of this.owners(column, scopes)) {
        addColumn(resolved, this.canonicalName(table), column);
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
      const known = tables.filter((table) => this.cache.get(table)?.columns.has(column));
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

  /** Reads the tables of `names` (written names) not cached yet in one query; a failed query is remembered. */
  async loadTables(names: Iterable<string>): Promise<void> {
    const missing = [...new Set(names)].filter((table) => !this.cache.has(table));
    if (missing.length === 0 || this.failed) {
      return;
    }
    try {
      const rows = await SafeSqlDriver.executeParamQuery(this.executor, COLUMNS_QUERY, [missing]);
      const found = new Map<string, TableInfo>();
      for (const row of rows) {
        const name = cell.text(row, 'table_name');
        if (!missing.includes(name)) {
          continue;
        }
        let info = found.get(name);
        if (!info) {
          info = { canonical: cell.text(row, 'canonical'), columns: new Set() };
          found.set(name, info);
        }
        const column = cell.nullableText(row, 'column_name');
        if (column !== null) {
          info.columns.add(column);
        }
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
