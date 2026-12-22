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
 * The column is found by table oid and name, which also covers a materialized view. A domain is read as its base type.
 * pg_stats is keyed by names, so those are matched too.
 */
const PROFILE_QUERY = `
            SELECT n.nspname AS type_schema,
                   t.typname AS type_name,
                   s.most_common_vals AS common_vals,
                   s.most_common_freqs AS common_freqs,
                   s.histogram_bounds
            FROM pg_catalog.pg_attribute a
            JOIN pg_catalog.pg_type d ON d.oid = a.atttypid
            JOIN pg_catalog.pg_type t ON t.oid = CASE WHEN d.typtype = 'd' THEN d.typbasetype ELSE d.oid END
            JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
            LEFT JOIN pg_catalog.pg_stats s
              ON s.schemaname = {} AND s.tablename = {} AND s.attname = {}
            WHERE a.attrelid = {}::oid AND a.attname = {} AND NOT a.attisdropped
            `;

/** How a column's values are written, classified once from the column's type. */
export type ColumnKind = 'integer' | 'float' | 'interval' | 'text' | 'temporal' | 'timeOfDay' | 'boolean' | 'other';

/** A column's type and the pg_stats statistics of it; a list is absent when pg has none. */
export interface ColumnProfile {
  kind: ColumnKind;
  /** The type's name in `pg_type`, the base type's for a domain. */
  typeName: string;
  /** The cast to the column's type; undefined for a type outside `pg_catalog`, which restricted mode refuses to name. */
  cast: string | undefined;
  /** Raw text of each element; null is a NULL element. */
  commonVals: (string | null)[] | null;
  /** Frequencies of `commonVals`, in the same order. */
  commonFreqs: number[] | null;
  histogramBounds: (string | null)[] | null;
}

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
  return {
    kind: columnKind(typeName),
    typeName,
    cast: typeSchema === 'pg_catalog' ? `::${identifier(typeSchema, typeName).toSql()}` : undefined,
    commonVals: parseStatList(cell.nullableText(row, 'common_vals')),
    commonFreqs: cell.nullableNumberArray(row, 'common_freqs'),
    histogramBounds: parseStatList(cell.nullableText(row, 'histogram_bounds')),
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
        table.schema,
        table.relname,
        columnName,
        table.oid,
        columnName,
      ]);
      return row ? toColumnProfile(row) : null;
    } catch (error) {
      log('WARNING', `Error getting column statistics for ${tableName}.${columnName}: ${errorMessage(error)}`);
      return null;
    }
  }
}
