import { errorMessage } from '../errors.ts';
import { log } from '../log.ts';
import type { CatalogColumns } from './catalog-columns.ts';
import * as cell from './cells.ts';
import { identifier } from './literal.ts';
import type { SqlExecutor } from './safe-sql.ts';
import { SafeSqlDriver } from './safe-sql.ts';
import type { Row } from './sql-driver.ts';
import { parseArrayLiteral } from './type-parsers.ts';

/**
 * The column is found by table oid and name, which also covers a materialized view. A domain, also one over another
 * domain, is read as its innermost base type. pg_stats is keyed by names, so those are matched too.
 */
const PROFILE_QUERY = `
            WITH RECURSIVE chain(oid, typtype, typbasetype) AS (
              SELECT d.oid, d.typtype, d.typbasetype
              FROM pg_catalog.pg_attribute a
              JOIN pg_catalog.pg_type d ON d.oid = a.atttypid
              WHERE a.attrelid = {}::oid AND a.attname = {} AND NOT a.attisdropped
              UNION ALL
              SELECT d.oid, d.typtype, d.typbasetype
              FROM chain c
              JOIN pg_catalog.pg_type d ON d.oid = c.typbasetype
              WHERE c.typtype = 'd'
            )
            SELECT n.nspname AS type_schema,
                   t.typname AS type_name,
                   t.typcategory = 'S' AS is_string,
                   t.typtype = 'e' AS is_enum,
                   t.typtype IN ('r', 'm') AS is_range,
                   e.typname AS element_type,
                   s.most_common_vals AS common_vals,
                   s.most_common_freqs AS common_freqs,
                   s.histogram_bounds
            FROM chain c
            JOIN pg_catalog.pg_type t ON t.oid = c.oid
            JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
            LEFT JOIN pg_catalog.pg_type e ON e.oid = t.typelem AND t.typcategory = 'A'
            LEFT JOIN pg_catalog.pg_stats s
              ON s.schemaname = {} AND s.tablename = {} AND s.attname = {}
            WHERE c.typtype <> 'd'
            `;

/** How a column's values are written, classified once from the column's type. */
export type ColumnKind = 'integer' | 'float' | 'interval' | 'text' | 'temporal' | 'timeOfDay' | 'boolean' | 'other';

/** A column's type and the pg_stats statistics of it; a list is absent when pg has none. */
export interface ColumnProfile {
  readonly kind: ColumnKind;
  /** The type's name in `pg_type`, the base type's for a domain. */
  readonly typeName: string;
  /** The element type's name in `pg_type` for an array type, else null. */
  readonly elementType: string | null;
  /** A range or multirange type. */
  readonly isRange: boolean;
  /** The cast to the column's type; undefined for a type outside `pg_catalog`, which restricted mode refuses to name. */
  readonly cast: string | undefined;
  /** Raw text of each element; null is a NULL element. */
  readonly commonVals: (string | null)[] | null;
  /** Frequencies of `commonVals`, in the same order. */
  readonly commonFreqs: number[] | null;
  /** Null also for a type whose histogram bounds are not to be written into a query. */
  readonly histogramBounds: (string | null)[] | null;
}

const INT2_RANGE = [-32_768n, 32_767n] as const;
const INT4_RANGE = [-2_147_483_648n, 2_147_483_647n] as const;
const INT8_RANGE = [-(2n ** 63n), 2n ** 63n - 1n] as const;

/** The lowest and highest value of an integer type, by its name in `pg_type`. */
export function integerRange(typeName: string): readonly [bigint, bigint] {
  switch (typeName) {
    case 'int2': {
      return INT2_RANGE;
    }
    case 'int4': {
      return INT4_RANGE;
    }
    default: {
      return INT8_RANGE;
    }
  }
}

/** The types an interval can be added to or subtracted from; a date takes a number of days, which keeps it a date. */
export const INTERVAL_SHIFTED_TYPES: ReadonlySet<string> = new Set([
  'timestamp',
  'timestamptz',
  'time',
  'timetz',
  'interval',
]);

/** The kinds whose histogram bounds may be written into a query, besides enums and uuid. */
const HISTOGRAM_KINDS: ReadonlySet<ColumnKind> = new Set([
  'integer',
  'float',
  'interval',
  'temporal',
  'timeOfDay',
  'boolean',
]);

/** The kind of a column, by its type's name in `pg_type`. */
export function columnKind(typeName: string): ColumnKind {
  switch (typeName) {
    case 'int2':
    case 'int4':
    case 'int8': {
      return 'integer';
    }
    case 'float4':
    case 'float8':
    case 'numeric': {
      return 'float';
    }
    case 'text':
    case 'varchar':
    case 'bpchar':
    case 'char':
    case 'name': {
      return 'text';
    }
    case 'date':
    case 'timestamp':
    case 'timestamptz': {
      return 'temporal';
    }
    case 'time':
    case 'timetz': {
      return 'timeOfDay';
    }
    case 'interval': {
      return 'interval';
    }
    case 'bool': {
      return 'boolean';
    }
    default: {
      return 'other';
    }
  }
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

function toColumnProfile(row: Row): ColumnProfile {
  const typeSchema = cell.text(row, 'type_schema');
  const typeName = cell.text(row, 'type_name');
  // A string type from an extension or a domain, such as citext, has no name `columnKind` knows.
  const kind = cell.boolean(row, 'is_string') ? 'text' : columnKind(typeName);
  // A histogram bound is one row's value and ends up in the advisor's output. Text, JSON and binary bounds are dropped
  // because they are often an email, a token or a document. Number, date and uuid bounds are row values too and are
  // kept because the plan depends on them.
  const keepsHistogram = HISTOGRAM_KINDS.has(kind) || typeName === 'uuid' || cell.boolean(row, 'is_enum');
  return {
    kind,
    typeName,
    elementType: cell.nullableText(row, 'element_type'),
    isRange: cell.boolean(row, 'is_range'),
    cast: typeSchema === 'pg_catalog' ? `::${identifier(typeSchema, typeName).toSql()}` : undefined,
    commonVals: parseStatList(cell.nullableText(row, 'common_vals')),
    commonFreqs: cell.nullableNumberArray(row, 'common_freqs'),
    histogramBounds: keepsHistogram ? parseStatList(cell.nullableText(row, 'histogram_bounds')) : null,
  };
}

/** Reads the profile of each column once, misses included. */
export class ColumnProfiles {
  private readonly sqlDriver: SqlExecutor;
  private readonly catalogColumns: CatalogColumns;
  private readonly cache = new Map<string, ColumnProfile | null>();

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
