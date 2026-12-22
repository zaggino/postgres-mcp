import { errorMessage } from '../errors.ts';
import { log } from '../log.ts';
import * as cell from './cells.ts';
import type { SqlExecutor } from './safe-sql.ts';
import { SafeSqlDriver } from './safe-sql.ts';

/** SQL text written by this module, not read from the database. */
type Sql = string;

/**
 * The table and columns of each name in `{}`, a `text[]` of table names as written in SQL (or canonical regclass text).
 * `parse_ident` splits a name into its parts, and the catalog is read directly, so nothing here raises: `to_regclass`
 * raises `permission denied for schema` for a schema the role cannot use. An unqualified name resolves to the table
 * `pg_table_is_visible` reports, which is the one `search_path` finds (a schema without USAGE is not on the effective
 * path); a qualified name is matched by schema name, which needs no USAGE. `canonical` is the name Postgres itself writes
 * for the table: bare when it is on the `search_path`, schema-qualified (and quoted where needed) otherwise.
 * `column_name` is NULL for a table with no columns.
 */
const COLUMNS_QUERY: Sql = `
  SELECT t.name AS table_name,
         c.oid AS oid,
         c.oid::pg_catalog.regclass::text AS canonical,
         n.nspname AS schema_name,
         c.relname AS relname,
         a.attname AS column_name
  FROM pg_catalog.unnest({}::text[]) AS t(name)
  CROSS JOIN LATERAL pg_catalog.parse_ident(t.name) AS p(parts)
  JOIN pg_catalog.pg_class c ON c.relname = p.parts[pg_catalog.cardinality(p.parts)]
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
  WHERE CASE
          WHEN pg_catalog.cardinality(p.parts) = 1 THEN pg_catalog.pg_table_is_visible(c.oid)
          ELSE pg_catalog.cardinality(p.parts) = 2 AND n.nspname = p.parts[1]
        END
`;

const PLAIN_NAME = /^[a-z_][a-z0-9_$]*$/u;

/**
 * A table name as written in SQL: each part stays bare when it is a plain lowercase identifier and is otherwise
 * double-quoted with embedded quotes doubled, joined with `.` when a schema is given. No keyword check is made, since
 * `parse_ident` accepts an unquoted keyword and a table the catalog resolves is keyed by its canonical regclass text
 * anyway. After resolution, a key the catalog could not resolve keeps this written name; it is inlined only into
 * `IndexDefinition`'s DDL, which is pre-existing behaviour.
 */
export function writtenTableName(schema: string | undefined, relname: string): string {
  const part = (name: string): string => (PLAIN_NAME.test(name) ? name : `"${name.replaceAll('"', '""')}"`);
  return schema === undefined ? part(relname) : `${part(schema)}.${part(relname)}`;
}

/** The tables of one query level an unqualified column could belong to. */
export interface CandidateScope {
  readonly tables: readonly string[];
  /** The level also reads a derived table or a CTE, whose output columns the catalog does not know. */
  readonly opaque: boolean;
}

/**
 * A column found in a statement. A qualified one names its written table. An unqualified one carries the scopes of the
 * query levels around it, innermost first: the first level with a table that has the column owns it, as in Postgres.
 * The catalog says which.
 */
export type ColumnReference = { readonly column: string; readonly table: string } | ScopedReference;

interface ScopedReference {
  readonly column: string;
  readonly scopes: readonly CandidateScope[];
}

/** Where the search for an unqualified column ends: the index of the scope, and the tables that own the column. */
interface Found {
  readonly scope: number;
  readonly owners: readonly string[];
}

/**
 * A table the catalog resolved: `key` is its canonical name (`c.oid::regclass::text`), and `oid` identifies it in
 * catalog queries, so none has to match it again by name.
 */
export interface CatalogTable {
  readonly key: string;
  readonly schema: string;
  readonly relname: string;
  readonly oid: number;
}

/** What the catalog says about a table: its identity and its column names. */
interface TableInfo extends CatalogTable {
  readonly columns: Set<string>;
}

/**
 * Resolves the tables a collector found, written as in the SQL (`writtenTableName`), to their canonical names
 * (`c.oid::regclass::text`), and places the unqualified columns it could not place against the columns the catalog says
 * each candidate table has. A table is read once per instance. A table the catalog cannot resolve keeps its written name.
 */
export class CatalogColumns {
  private readonly executor: SqlExecutor;
  /** Written table name, and the canonical key of each resolved table, to what the catalog says; null when it has no such table. */
  private readonly cache = new Map<string, TableInfo | null>();
  /** Set once a read failed; the catalog is not queried again by this instance. */
  private failed = false;

  constructor(executor: SqlExecutor) {
    this.executor = executor;
  }

  /**
   * The canonical name of a written table name: its own when the catalog does not know the table. Valid only for names
   * `resolve` has loaded; for any other name it is the name itself.
   */
  private canonicalName(written: string): string {
    return this.cache.get(written)?.key ?? written;
  }

  /**
   * For each reference, the canonical names of the tables that own its column: its written table, or what `search`
   * finds for an unqualified one. A written table the catalog shows without the column owns nothing, since a system
   * column or a column alias cannot be indexed. Two spellings of one table give the same name.
   */
  async resolve(references: readonly ColumnReference[]): Promise<Map<ColumnReference, readonly string[]>> {
    await this.loadTables(
      references.flatMap((reference) =>
        'table' in reference ? [reference.table] : reference.scopes.flatMap((scope) => scope.tables)
      )
    );
    return new Map(
      references.map((reference) => {
        const tables =
          'table' in reference
            ? this.writtenOwners(reference)
            : (this.search(reference.column, reference.scopes)?.owners ?? []);
        return [reference, tables.map((table) => this.canonicalName(table))];
      })
    );
  }

  /**
   * For each reference, the index of the scope its search ends at: the one that has the column, or may have it. Undefined
   * when no scope can have it.
   */
  async scopesReached(references: readonly ScopedReference[]): Promise<readonly (number | undefined)[]> {
    await this.loadTables(references.flatMap(({ scopes }) => scopes.flatMap(({ tables }) => tables)));
    return references.map(({ column, scopes }) => this.search(column, scopes)?.scope);
  }

  /** The written table of a qualified column, unless the catalog shows it without that column. */
  private writtenOwners({ table, column }: { readonly table: string; readonly column: string }): readonly string[] {
    return this.cache.get(table)?.columns.has(column) === false ? [] : [table];
  }

  /**
   * The tables of the innermost scope where the catalog shows `column`. A scope where no table has it ends the search
   * when something in it may produce the column: the one table whose columns are unknown (not visible to the catalog,
   * or the read failed) then gets it, even beside a derived table that may be the real owner, and with several such
   * tables, or a derived table or CTE, nothing does (an output column of a derived table, say). Otherwise the search
   * goes on to the enclosing scope.
   */
  private search(column: string, scopes: readonly CandidateScope[]): Found | undefined {
    for (const [scope, { tables, opaque }] of scopes.entries()) {
      const known = tables.filter((table) => this.cache.get(table)?.columns.has(column));
      if (known.length > 0) {
        return { scope, owners: known };
      }
      const unknown = tables.filter((table) => !this.cache.get(table));
      if (unknown.length === 1) {
        return { scope, owners: unknown };
      }
      if (unknown.length > 0 || opaque) {
        return { scope, owners: [] };
      }
    }
    return undefined;
  }

  /**
   * What the catalog says about a table, by written name or canonical key: read once per instance. Undefined when the
   * catalog has no such table or the read failed.
   */
  async table(key: string): Promise<CatalogTable | undefined> {
    return (await this.tables([key])).get(key);
  }

  /**
   * The tables of `keys` (written names or canonical keys), loading the ones not cached in one query: each key the
   * catalog resolves, to its table. A key it does not know, or any key once a read failed, is absent.
   */
  async tables(keys: Iterable<string>): Promise<Map<string, CatalogTable>> {
    const wanted = [...new Set(keys)];
    await this.loadTables(wanted);
    const found = new Map<string, CatalogTable>();
    for (const key of wanted) {
      const info = this.cache.get(key);
      if (info) {
        found.set(key, { key: info.key, schema: info.schema, relname: info.relname, oid: info.oid });
      }
    }
    return found;
  }

  /** Reads the tables of `names` (written names) not cached yet in one query; a failed query is remembered. */
  private async loadTables(names: Iterable<string>): Promise<void> {
    const missing = [...new Set(names)].filter((table) => !this.cache.has(table));
    if (missing.length === 0 || this.failed) {
      return;
    }
    try {
      const rows = await SafeSqlDriver.executeParamQuery(this.executor, COLUMNS_QUERY, [missing]);
      const found = new Map<string, TableInfo>();
      for (const row of rows) {
        const name = cell.text(row, 'table_name');
        let info = found.get(name);
        if (!info) {
          info = {
            key: cell.text(row, 'canonical'),
            schema: cell.text(row, 'schema_name'),
            relname: cell.text(row, 'relname'),
            oid: cell.integer(row, 'oid'),
            columns: new Set(),
          };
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
      // A canonical key passed back in is found without a query.
      for (const info of found.values()) {
        if (!this.cache.has(info.key)) {
          this.cache.set(info.key, info);
        }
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
