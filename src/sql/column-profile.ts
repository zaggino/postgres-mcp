import { errorMessage } from '../errors.ts';
import { log } from '../log.ts';
import type { CatalogColumns } from './catalog-columns.ts';
import * as cell from './cells.ts';
import { identifier } from './literal.ts';
import type { ColumnKind } from './pg-types.ts';
import { columnKind } from './pg-types.ts';
import type { SqlExecutor } from './safe-sql.ts';
import { SafeSqlDriver } from './safe-sql.ts';
import type { Row } from './sql-driver.ts';
import { parseArrayLiteral } from './type-parsers.ts';

/** Follows a domain down `chain` to its base type. */
const DOMAIN_ARM = `
              UNION ALL
              SELECT d.oid, d.typtype, d.typbasetype
              FROM chain c
              JOIN pg_catalog.pg_type d ON d.oid = c.typbasetype
              WHERE c.typtype = 'd'`;

const TYPE_COLUMNS = `n.nspname AS type_schema,
                   t.typname AS type_name,
                   t.typcategory = 'S' AS is_string,
                   (SELECT l.enumlabel FROM pg_catalog.pg_enum l
                    WHERE l.enumtypid = COALESCE(e.oid, t.oid) ORDER BY l.enumsortorder LIMIT 1) AS first_label,
                   e.typname AS element_type,
                   en.nspname AS element_schema,
                   COALESCE(pg_catalog.pg_type_is_visible(e.oid), false) AS element_visible`;

const TYPE_JOINS = `FROM chain c
            JOIN pg_catalog.pg_type t ON t.oid = c.oid
            JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
            LEFT JOIN pg_catalog.pg_type e ON e.oid = t.typelem AND t.typcategory = 'A'
            LEFT JOIN pg_catalog.pg_namespace en ON en.oid = e.typnamespace`;

/**
 * The column is found by table oid and name, which also covers a materialized view. A domain, also one over another
 * domain, is read as its innermost base type. pg_stats is keyed by names, so those are matched too.
 */
const PROFILE_QUERY = `
            WITH RECURSIVE chain(oid, typtype, typbasetype) AS (
              SELECT d.oid, d.typtype, d.typbasetype
              FROM pg_catalog.pg_attribute a
              JOIN pg_catalog.pg_type d ON d.oid = a.atttypid
              WHERE a.attrelid = {}::oid AND a.attname = {} AND NOT a.attisdropped${DOMAIN_ARM}
            )
            SELECT ${TYPE_COLUMNS},
                   s.most_common_vals AS common_vals,
                   s.most_common_freqs AS common_freqs,
                   s.histogram_bounds
            ${TYPE_JOINS}
            LEFT JOIN pg_catalog.pg_stats s
              ON s.schemaname = {} AND s.tablename = {} AND s.attname = {}
            WHERE c.typtype <> 'd'
            `;

/** The columns of `PROFILE_QUERY` for a type on its own, which has no statistics. */
const TYPE_QUERY = `
            WITH RECURSIVE chain(oid, typtype, typbasetype) AS (
              SELECT d.oid, d.typtype, d.typbasetype
              FROM pg_catalog.pg_type d
              WHERE d.oid = {}::oid${DOMAIN_ARM}
            )
            SELECT ${TYPE_COLUMNS},
                   NULL AS common_vals,
                   NULL AS common_freqs,
                   NULL AS histogram_bounds
            ${TYPE_JOINS}
            WHERE c.typtype <> 'd'
            `;

/** A column's type and the pg_stats statistics of it; a list is absent when pg has none. */
export interface ColumnProfile {
  readonly kind: ColumnKind;
  /** The type's name in `pg_type`, the base type's for a domain. */
  readonly typeName: string;
  /** The element type's name in `pg_type` for an array type, else null. */
  readonly elementType: string | null;
  /** The first label of an enum type, which is part of the schema and no row's value; else null. */
  readonly firstLabel: string | null;
  /** The first label of the element type of an enum array, else null. */
  readonly elementLabel: string | null;
  /** The cast to the column's type; undefined for a type outside `pg_catalog`, which restricted mode refuses to name. */
  readonly cast: string | undefined;
  /**
   * The cast to the element type of an array, unqualified when it is outside `pg_catalog` and on the search_path, else
   * undefined; `cast` for a type that is no array.
   */
  readonly elementCast: string | undefined;
  /** Raw text of each element; null is a NULL element. */
  readonly commonVals: (string | null)[] | null;
  /** Frequencies of `commonVals`, in the same order. */
  readonly commonFreqs: number[] | null;
  /** Null also for a type whose histogram bounds are not to be written into a query. */
  readonly histogramBounds: (string | null)[] | null;
}

function isStatList(value: unknown): value is (string | null)[] {
  return Array.isArray(value) && value.every((item) => item === null || typeof item === 'string');
}

/** A pg_stats anyarray column is raw `{a,b}` text; NULL, or anything but a flat list, means no usable statistics. */
function parseStatList(raw: string | null): (string | null)[] | null {
  if (raw === null) {
    return null;
  }
  try {
    const parsed: unknown = parseArrayLiteral(raw, ',', (value) => value);
    if (isStatList(parsed)) {
      return parsed;
    }
  } catch {
    // A malformed array has no usable statistics.
  }
  return null;
}

function catalogCast(typeName: string): string {
  return `::${identifier('pg_catalog', typeName).toSql()}`;
}

function elementCastOf(row: Row, elementType: string): string | undefined {
  if (cell.nullableText(row, 'element_schema') === 'pg_catalog') {
    return catalogCast(elementType);
  }
  return cell.boolean(row, 'element_visible') ? `::${identifier(elementType).toSql()}` : undefined;
}

/** The kind of a column's type; only the name of a `pg_catalog` type says what it holds. */
function kindOf(row: Row, isBuiltIn: boolean, typeName: string): ColumnKind {
  // A string type from an extension or a domain, such as citext, has no name `columnKind` knows.
  if (cell.boolean(row, 'is_string')) {
    return 'text';
  }
  // A type outside `pg_catalog` can have the name of a built-in one and hold something else.
  return isBuiltIn ? columnKind(typeName) : 'other';
}

function toColumnProfile(row: Row): ColumnProfile {
  const typeSchema = cell.text(row, 'type_schema');
  const typeName = cell.text(row, 'type_name');
  const isBuiltIn = typeSchema === 'pg_catalog';
  const cast = isBuiltIn ? catalogCast(typeName) : undefined;
  const elementType = cell.nullableText(row, 'element_type');
  const kind = kindOf(row, isBuiltIn, typeName);
  const label = cell.nullableText(row, 'first_label');
  const firstLabel = elementType === null ? label : null;
  // A histogram bound is one row's value and ends up in the advisor's output. Text, JSON and binary bounds are dropped
  // because they are often an email, a token or a document. Number, date and uuid bounds are row values too and are
  // kept because the plan depends on them. Common values of every type, JSON and binary included, are written into the
  // query, although Postgres lists a value as common once it repeats, which can be in only a few rows.
  const keepsHistogram =
    (kind !== 'text' && kind !== 'other') || (isBuiltIn && typeName === 'uuid') || firstLabel !== null;
  return {
    kind,
    typeName,
    elementType,
    firstLabel,
    elementLabel: elementType === null ? null : label,
    cast,
    elementCast: elementType === null ? cast : elementCastOf(row, elementType),
    commonVals: parseStatList(cell.nullableText(row, 'common_vals')),
    commonFreqs: cell.nullableNumberArray(row, 'common_freqs'),
    histogramBounds: keepsHistogram ? parseStatList(cell.nullableText(row, 'histogram_bounds')) : null,
  };
}

/** Reads the profile of each column and type once, misses included. */
export class ColumnProfiles {
  private readonly sqlDriver: SqlExecutor;
  private readonly catalogColumns: CatalogColumns;
  private readonly cache = new Map<string, ColumnProfile | null>();
  private readonly typeCache = new Map<number, ColumnProfile | null>();

  constructor(sqlDriver: SqlExecutor, catalogColumns: CatalogColumns) {
    this.sqlDriver = sqlDriver;
    this.catalogColumns = catalogColumns;
  }

  /** The type and pg_stats statistics of a column; null when the catalog has none or cannot be read. */
  async get(tableName: string, columnName: string): Promise<ColumnProfile | null> {
    const cacheKey = `${tableName}.${columnName}`;
    const cached = this.cache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const profile = await this.load(tableName, columnName);
    this.cache.set(cacheKey, profile);
    return profile;
  }

  /** The profile of a type without statistics; null when the catalog has no such type or cannot be read. */
  async ofType(oid: number): Promise<ColumnProfile | null> {
    const cached = this.typeCache.get(oid);
    if (cached !== undefined) {
      return cached;
    }
    const profile = await this.loadType(oid);
    this.typeCache.set(oid, profile);
    return profile;
  }

  private async loadType(oid: number): Promise<ColumnProfile | null> {
    try {
      const [row] = await SafeSqlDriver.executeParamQuery(this.sqlDriver, TYPE_QUERY, [oid]);
      return row ? toColumnProfile(row) : null;
    } catch (error) {
      log('WARNING', `Error getting the type with oid ${oid}: ${errorMessage(error)}`);
      return null;
    }
  }

  private async load(tableName: string, columnName: string): Promise<ColumnProfile | null> {
    try {
      const table = await this.catalogColumns.table(tableName);
      if (!table) {
        return null;
      }
      const [row] = await SafeSqlDriver.executeParamQuery(this.sqlDriver, PROFILE_QUERY, [
        table.oid,
        columnName,
        table.schema,
        table.relname,
        columnName,
      ]);
      return row ? toColumnProfile(row) : null;
    } catch (error) {
      log('WARNING', `Error getting column statistics for ${tableName}.${columnName}: ${errorMessage(error)}`);
      return null;
    }
  }
}
