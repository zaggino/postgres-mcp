import * as cell from './cells.ts';
import type { ParameterRole, ParameterUse } from './column-collector.ts';
import type { Identifier } from './literal.ts';
import { identifier, literal } from './literal.ts';
import type { Row } from './sql-driver.ts';
import { parseArrayLiteral } from './type-parsers.ts';

/** SQL text written by this module, not read from the database. */
type Sql = string;

/** How a column's values are written, classified once from the column's type. */
type ColumnKind = 'integer' | 'float' | 'interval' | 'text' | 'temporal' | 'boolean' | 'other';

/** A column's type and the pg_stats statistics of it; a list is absent when pg has none. */
export interface ColumnStats {
  kind: ColumnKind;
  /** The column's type, which every statistics value is cast to. */
  type: Identifier;
  /** Raw text of each element; null is a NULL element. */
  commonVals: (string | null)[] | null;
  /** Frequencies of `commonVals`, in the same order. */
  commonFreqs: number[] | null;
  histogramBounds: (string | null)[] | null;
}

function includesAny(text: string, needles: readonly string[]): boolean {
  return needles.some((needle) => text.includes(needle));
}

/**
 * The SQL with a cast to `type`, so its spelling cannot change the operator chosen. Restricted mode refuses a type
 * outside `pg_catalog`, so for one the SQL stays an untyped literal, which Postgres reads as the other operand's type.
 */
function withType(sql: Sql, type: Identifier): Sql {
  return type.parts[0] === 'pg_catalog' ? `${sql}::${type.toSql()}` : sql;
}

/** A statistics value as a literal of the column's type. */
function typedLiteral(value: string, type: Identifier): Sql {
  return withType(literal(value), type);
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

/** The kind of a column, by its type's `udt_name`. */
function columnKind(typeName: string): ColumnKind {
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
    case 'time':
    case 'timetz':
    case 'timestamp':
    case 'timestamptz': {
      return 'temporal';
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

export function toColumnStats(row: Row): ColumnStats {
  const typeName = cell.text(row, 'type_name');
  return {
    kind: columnKind(typeName),
    type: identifier(cell.text(row, 'type_schema'), typeName),
    commonVals: parseStatList(cell.nullableText(row, 'common_vals')),
    commonFreqs: cell.nullableNumberArray(row, 'common_freqs'),
    histogramBounds: parseStatList(cell.nullableText(row, 'histogram_bounds')),
  };
}

function firstNonNull(values: (string | null)[] | null): string | undefined {
  return values?.find((value) => value !== null) ?? undefined;
}

const INT2_RANGE = [-32_768n, 32_767n] as const;
const INT4_RANGE = [-2_147_483_648n, 2_147_483_647n] as const;
const INT8_RANGE = [-(2n ** 63n), 2n ** 63n - 1n] as const;
const FLOAT4_MAX = 3.4028235e38;
const INTEGER_PATTERN = /^-?\d+$/u;
/** A value each of these types accepts; no other type without a kind of its own has a known one. */
const OTHER_CONSTANTS: ReadonlyMap<string, string> = new Map([
  ['uuid', '00000000-0000-0000-0000-000000000000'],
  ['json', '{}'],
  ['jsonb', '{}'],
  ['inet', '0.0.0.0'],
  ['cidr', '0.0.0.0/0'],
  ['money', '41'],
]);
const NOON = "'12:00:00'";

function typeNameOf(stats: ColumnStats): string {
  return stats.type.parts.at(-1) ?? '';
}

function isTimeOfDay(typeName: string): boolean {
  return typeName === 'time' || typeName === 'timetz';
}

function integerRange(typeName: string): readonly [bigint, bigint] {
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

/** A small +/- adjustment (5%, 1 around zero) around the most common value, by the column's type; never out of range. */
function commonValueBound(mostCommon: string, stats: ColumnStats, isLower: boolean): string {
  const typeName = typeNameOf(stats);
  if (stats.kind === 'integer' && INTEGER_PATTERN.test(mostCommon)) {
    const value = BigInt(mostCommon);
    const adjustment = value === 0n ? 1n : (value < 0n ? -value : value) / 20n;
    const [min, max] = integerRange(typeName);
    const adjusted = isLower ? value - adjustment : value + adjustment;
    if (adjusted < min) {
      return String(min);
    }
    return String(adjusted > max ? max : adjusted);
  }
  // numeric stays as written: Number() would lose its precision
  if (stats.kind === 'float' && typeName !== 'numeric') {
    const value = Number(mostCommon);
    if (!Number.isFinite(value)) {
      return mostCommon;
    }
    const adjustment = value === 0 ? 1 : Math.abs(value) * 0.05;
    const adjusted = isLower ? value - adjustment : value + adjustment;
    if (!Number.isFinite(adjusted) || (typeName === 'float4' && Math.abs(adjusted) > FLOAT4_MAX)) {
      return mostCommon;
    }
    return String(adjusted);
  }
  return mostCommon;
}

/** Stay within 10% of the median histogram bound in either direction. */
function histogramBound(bounds: (string | null)[], isLower: boolean): string | null {
  const medianIdx = Math.floor(bounds.length / 2);
  const idxOffset = Math.max(1, Math.floor(bounds.length / 10));
  const boundIdx = isLower ? Math.max(0, medianIdx - idxOffset) : Math.min(bounds.length - 1, medianIdx + idxOffset);
  return bounds[boundIdx] ?? null;
}

/** A value from the statistics of a column. */
function sampleOf(stats: ColumnStats): string | undefined {
  return firstNonNull(stats.commonVals) ?? firstNonNull(stats.histogramBounds);
}

/** A value of a type without a kind of its own: from the statistics, else the type's constant, else NULL. */
function otherValue(stats: ColumnStats): Sql {
  const value = sampleOf(stats) ?? OTHER_CONSTANTS.get(typeNameOf(stats));
  return value === undefined ? withType('NULL', stats.type) : typedLiteral(value, stats.type);
}

/** Very conservative defaults as a last resort. */
function defaultBound(stats: ColumnStats, isLower: boolean): Sql {
  switch (stats.kind) {
    case 'integer': {
      return isLower ? '10' : '20';
    }
    case 'float': {
      return isLower ? '10.0' : '20.0';
    }
    case 'interval': {
      return isLower ? "'1 day'" : "'2 days'";
    }
    case 'temporal': {
      if (isTimeOfDay(typeNameOf(stats))) {
        return NOON;
      }
      return isLower ? "'2023-01-01'" : "'2023-01-31'";
    }
    case 'boolean': {
      return 'true';
    }
    case 'text': {
      return isLower ? "'m'" : "'n'";
    }
    case 'other': {
      return otherValue(stats);
    }
    default: {
      return otherValue(stats);
    }
  }
}

/** The index of the most frequent non-null common value, when the frequencies line up with the values; else -1. */
function mostCommonIndex(commonVals: (string | null)[], commonFreqs: number[] | null): number {
  if (!commonFreqs || commonVals.length !== commonFreqs.length) {
    return -1;
  }
  let best = -1;
  for (const [index, value] of commonVals.entries()) {
    if (value !== null && (best === -1 || (commonFreqs[index] ?? 0) > (commonFreqs[best] ?? 0))) {
      best = index;
    }
  }
  return best;
}

/** Tight bound values for range queries based on column statistics. */
function boundValues(stats: ColumnStats, isLower: boolean): Sql {
  const { commonVals, commonFreqs, histogramBounds, type } = stats;
  const bound = (value: string) => typedLiteral(commonValueBound(value, stats, isLower), type);

  // Most common values are statistically the most relevant
  const mostCommon = commonVals?.[mostCommonIndex(commonVals, commonFreqs)];
  if (typeof mostCommon === 'string') {
    return bound(mostCommon);
  }

  // Next, try histogram bounds focusing on central values
  if (histogramBounds && histogramBounds.length >= 3) {
    const value = histogramBound(histogramBounds, isLower);
    if (value !== null) {
      return typedLiteral(value, type);
    }
  }

  // The first common value, when the frequencies do not line up with the values
  const firstCommon = firstNonNull(commonVals);
  if (firstCommon !== undefined) {
    return bound(firstCommon);
  }
  return defaultBound(stats, isLower);
}

function stringReplacement(stats: ColumnStats): Sql {
  const sample = firstNonNull(stats.commonVals);
  return sample === undefined ? "'sample_value'" : typedLiteral(sample, stats.type);
}

function numericReplacement(stats: ColumnStats, isRange: boolean): Sql {
  const commonVals = stats.commonVals ?? [];
  const histogramBounds = stats.histogramBounds ?? [];
  let value: string | null | undefined;
  if (histogramBounds.length > 0 && isRange) {
    // For range queries, use a value in the middle
    if (histogramBounds.length > 1) {
      value = histogramBounds[Math.floor(histogramBounds.length / 2)];
    }
  } else if (commonVals.length > 0 && !isRange) {
    value = firstNonNull(commonVals);
  } else if (histogramBounds.length > 0) {
    value = firstNonNull(histogramBounds);
  }
  if (typeof value === 'string') {
    return typedLiteral(value, stats.type);
  }
  if (stats.kind === 'integer') {
    return '41';
  }
  return stats.kind === 'interval' ? "'1 day'" : '41.5';
}

/** A value to compare a column of this type with, for equality or for a range. */
function comparisonValue(stats: ColumnStats, isRange: boolean): Sql {
  switch (stats.kind) {
    case 'text': {
      return stringReplacement(stats);
    }
    case 'integer':
    case 'float':
    case 'interval': {
      return numericReplacement(stats, isRange);
    }
    case 'temporal': {
      if (isTimeOfDay(typeNameOf(stats))) {
        return NOON;
      }
      return isRange ? "'2023-01-15'" : "'2023-01-01'";
    }
    case 'boolean': {
      return 'true';
    }
    case 'other': {
      return otherValue(stats);
    }
    default: {
      return otherValue(stats);
    }
  }
}

/** An array of one value of the column's type, to compare the column with. */
function arrayValue(stats: ColumnStats): Sql {
  if (stats.type.parts[0] === 'pg_catalog') {
    return `ARRAY[${comparisonValue(stats, false)}]::${stats.type.toSql()}[]`;
  }
  // `ARRAY[...]` without a cast is a text[], so the untyped form is an array literal.
  const sample = sampleOf(stats);
  return literal(sample === undefined ? [] : [sample]);
}

/** A quoted constant the type accepts, or undefined for a type that has no safe one (an array type included). */
function typeConstant(type: string): Sql | undefined {
  switch (columnKind(type)) {
    case 'integer':
    case 'float': {
      return "'41'";
    }
    case 'text': {
      return "'sample_value'";
    }
    case 'temporal': {
      return isTimeOfDay(type) ? NOON : "'2023-01-01'";
    }
    case 'interval': {
      return "'2 days'";
    }
    case 'boolean': {
      return "'true'";
    }
    case 'other': {
      const constant = OTHER_CONSTANTS.get(type);
      return constant === undefined ? undefined : literal(constant);
    }
    default: {
      return undefined;
    }
  }
}

/** A value for a parameter that only its cast describes; the cast in the text types a NULL. */
function castValue(type: string): Sql {
  return typeConstant(type) ?? 'NULL';
}

/** A value guessed from the column's name, quoted so Postgres reads it as the type of the other operand. */
function guessedValue(columnName: string | undefined): Sql {
  const name = columnName?.toLowerCase() ?? '';
  // Ids go first: a name such as `candidate_id` contains `date`.
  if (name.endsWith('id')) {
    return "'44'";
  }
  if (includesAny(name, ['date', 'time', 'created', 'updated'])) {
    return "'2023-01-01'";
  }
  return includesAny(name, ['status', 'type', 'state']) ? "'active'" : "'44'";
}

const DATE_ARITHMETIC_TYPES: ReadonlySet<string> = new Set(['date', 'timestamp', 'timestamptz', 'interval']);

/** The value for a use that compares the parameter with a column, or bounds it. */
function comparedValue(use: ParameterRole, columnName: string | undefined, stats: ColumnStats | null): Sql {
  if (use === 'lower' || use === 'upper') {
    if (stats) {
      return boundValues(stats, use === 'lower');
    }
    return use === 'lower' ? "'10'" : "'100'";
  }
  return stats ? comparisonValue(stats, use === 'range') : guessedValue(columnName);
}

/** The value for one use of a parameter. */
type UseValue = (parameter: ParameterUse, stats: ColumnStats | null) => Sql;

const comparisonUse: UseValue = ({ use, column, cast }, stats) =>
  cast && !stats ? castValue(cast.type) : comparedValue(use, column?.name, stats);

const USE_VALUES: Readonly<Record<ParameterRole, UseValue>> = {
  equality: comparisonUse,
  range: comparisonUse,
  lower: comparisonUse,
  upper: comparisonUse,
  limit: () => '100',
  offset: () => '0',
  // An array type is named after its element type with a leading underscore.
  element: ({ cast }, stats) => {
    if (cast) {
      return castValue(cast.type);
    }
    return stats ? castValue(typeNameOf(stats).replace(/^_/u, '')) : "'44'";
  },
  array: (_parameter, stats) => (stats ? arrayValue(stats) : "'{}'"),
  pattern: (_parameter, stats) => (stats ? "'%test%'" : "'%sample%'"),
  // The column is the other operand, so a cast on the parameter says more about its type.
  arithmetic: ({ cast }, stats) => {
    if (cast) {
      return castValue(cast.type);
    }
    return stats && DATE_ARITHMETIC_TYPES.has(typeNameOf(stats)) ? "'1 day'::interval" : '44';
  },
  other: ({ cast }) => (cast ? castValue(cast.type) : "'sample_value'"),
};

/** The SQL to write in place of a parameter; `stats` is null when the column or its type is unknown. */
export function parameterValue(parameter: ParameterUse, stats: ColumnStats | null): Sql {
  const { use, cast } = parameter;
  // `type '...'` takes a string constant only, so neither a `::` cast nor NULL can go there.
  if (cast?.literal) {
    const sample = stats && typeNameOf(stats) === cast.type ? sampleOf(stats) : undefined;
    return typeConstant(cast.type) ?? literal(sample ?? 'sample_value');
  }
  return USE_VALUES[use](parameter, stats);
}
