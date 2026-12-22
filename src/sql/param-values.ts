import type { ColumnKind, ColumnProfile } from './column-profile.ts';
import { columnKind } from './column-profile.ts';
import { identifier, literal } from './literal.ts';
import type { ParameterRole, ParameterUse } from './parameter-uses.ts';

/** SQL text written by this module, not read from the database. */
type Sql = string;

function includesAny(text: string, needles: readonly string[]): boolean {
  return needles.some((needle) => text.includes(needle));
}

/**
 * A statistics value or a constant as a literal of the column's type, so its spelling cannot change the operator chosen.
 * Without a cast, Postgres reads the literal as the other operand's type.
 */
function typedLiteral(value: string, { cast }: ColumnProfile): Sql {
  return `${literal(value)}${cast ?? ''}`;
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

/** The uses a column without statistics has a value for. */
type DefaultUse = 'equality' | 'range' | 'lower' | 'upper';

const NOON = '12:00:00';
/** Unquoted text, like `OTHER_CONSTANTS`. */
const KIND_DEFAULTS: Readonly<Record<Exclude<ColumnKind, 'other'>, Readonly<Record<DefaultUse, string>>>> = {
  integer: { equality: '41', range: '41', lower: '10', upper: '20' },
  float: { equality: '41.5', range: '41.5', lower: '10.0', upper: '20.0' },
  interval: { equality: '1 day', range: '1 day', lower: '1 day', upper: '2 days' },
  text: { equality: 'sample_value', range: 'sample_value', lower: 'm', upper: 'n' },
  temporal: { equality: '2023-01-01', range: '2023-01-15', lower: '2023-01-01', upper: '2023-01-31' },
  timeOfDay: { equality: NOON, range: NOON, lower: NOON, upper: NOON },
  boolean: { equality: 'true', range: 'true', lower: 'true', upper: 'true' },
};

/** The unquoted text of a constant the type accepts, or undefined for a type that has no safe one (an array type included). */
function constantOf(typeName: string, use: DefaultUse): string | undefined {
  const kind = columnKind(typeName);
  return kind === 'other' ? OTHER_CONSTANTS.get(typeName) : KIND_DEFAULTS[kind][use];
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
function commonValueBound(mostCommon: string, profile: ColumnProfile, isLower: boolean): string {
  const { kind, typeName } = profile;
  if (kind === 'integer' && INTEGER_PATTERN.test(mostCommon)) {
    const value = BigInt(mostCommon);
    const magnitude = value < 0n ? -value : value;
    const adjustment = value === 0n ? 1n : magnitude / 20n;
    const [min, max] = integerRange(typeName);
    const adjusted = isLower ? value - adjustment : value + adjustment;
    if (adjusted < min) {
      return String(min);
    }
    return String(adjusted > max ? max : adjusted);
  }
  // numeric stays as written: Number() would lose its precision
  if (kind === 'float' && typeName !== 'numeric') {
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
function sampleOf({ commonVals, histogramBounds }: ColumnProfile): string | undefined {
  return firstNonNull(commonVals) ?? firstNonNull(histogramBounds);
}

/** The value for a column that has no statistics to take one from: the type's constant, else NULL. */
function defaultValue(profile: ColumnProfile, use: DefaultUse): Sql {
  const constant = constantOf(profile.typeName, use);
  return constant === undefined ? `NULL${profile.cast ?? ''}` : typedLiteral(constant, profile);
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
function boundValue(profile: ColumnProfile, use: 'lower' | 'upper'): Sql {
  const { commonVals, commonFreqs, histogramBounds } = profile;
  const isLower = use === 'lower';
  const bound = (value: string) => typedLiteral(commonValueBound(value, profile, isLower), profile);

  // Most common values are statistically the most relevant
  const mostCommon = commonVals?.[mostCommonIndex(commonVals, commonFreqs)];
  if (typeof mostCommon === 'string') {
    return bound(mostCommon);
  }

  // Next, try histogram bounds focusing on central values
  if (histogramBounds && histogramBounds.length >= 3) {
    const value = histogramBound(histogramBounds, isLower);
    if (value !== null) {
      return typedLiteral(value, profile);
    }
  }

  // The first common value, when the frequencies do not line up with the values
  const firstCommon = firstNonNull(commonVals);
  return firstCommon === undefined ? defaultValue(profile, use) : bound(firstCommon);
}

/** The statistics value to compare a column with. */
function comparisonSample(profile: ColumnProfile, use: 'equality' | 'range'): string | undefined {
  const { kind, commonVals, histogramBounds } = profile;
  if (use === 'range') {
    // A range takes the middle of the histogram, so it matches part of the table.
    return histogramBounds?.[Math.floor(histogramBounds.length / 2)] ?? sampleOf(profile);
  }
  // A unique text column has only histogram bounds, which are real rows' values (emails, tokens) that would end up in
  // the advisor's output, and a constant plans the same.
  return kind === 'text' ? firstNonNull(commonVals) : sampleOf(profile);
}

/** A value to compare a column with, for equality or for a range: from the statistics, else the type's default. */
function comparisonValue(profile: ColumnProfile, use: 'equality' | 'range'): Sql {
  const sample = comparisonSample(profile, use);
  return sample === undefined ? defaultValue(profile, use) : typedLiteral(sample, profile);
}

/** An array of one value of the column's type, to compare the column with. */
function arrayValue(profile: ColumnProfile): Sql {
  if (profile.cast !== undefined) {
    return `ARRAY[${comparisonValue(profile, 'equality')}]${profile.cast}[]`;
  }
  // `ARRAY[...]` without a cast is a text[], so the untyped form is an array literal.
  const sample = sampleOf(profile);
  return literal(sample === undefined ? [] : [sample]);
}

/** A quoted constant of the type, or undefined for a type that has none. */
function typeConstant(type: string): Sql | undefined {
  const constant = constantOf(type, 'equality');
  return constant === undefined ? undefined : literal(constant);
}

/** A value for a parameter that only its cast describes; the cast in the text types a NULL. */
function castValue(type: string): Sql {
  return typeConstant(type) ?? 'NULL';
}

/** A value to compare with the elements of an array column. */
function elementValue({ typeName, cast }: ColumnProfile): Sql {
  // An array type is named after its element type with a leading underscore.
  const element = typeName.replace(/^_/u, '');
  // `ARRAY['41']` is a text[], so the element needs its own cast; a type outside `pg_catalog` gets none.
  const elementCast = cast === undefined ? '' : `::${identifier('pg_catalog', element).toSql()}`;
  return `${castValue(element)}${elementCast}`;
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

/** The types an interval can be added to or subtracted from; a date takes a number of days, which keeps it a date. */
const INTERVAL_SHIFTED_TYPES: ReadonlySet<string> = new Set(['timestamp', 'timestamptz', 'time', 'timetz', 'interval']);

const PATTERN = "'%sample%'";

/** The value for a use that compares the parameter with a column, or bounds it. */
function comparedValue(use: ParameterRole, columnName: string | undefined, profile: ColumnProfile | null): Sql {
  if (use === 'lower' || use === 'upper') {
    if (profile) {
      return boundValue(profile, use);
    }
    return use === 'lower' ? "'10'" : "'100'";
  }
  if (!profile) {
    return guessedValue(columnName);
  }
  return comparisonValue(profile, use === 'range' ? 'range' : 'equality');
}

/** The value for one use of a parameter. */
type UseValue = (parameter: ParameterUse, profile: ColumnProfile | null) => Sql;

/** A use where a cast in the text describes the parameter fully, so `value` serves the uncast one only. */
function uncast(value: (profile: ColumnProfile | null) => Sql): UseValue {
  return ({ cast }, profile) => (cast ? castValue(cast.type) : value(profile));
}

const comparisonUse: UseValue = ({ use, column, cast }, profile) => {
  // Beside a range column the cast names the type of an element, which the column's statistics do not hold.
  if (cast && (!profile || profile.typeName.endsWith('range'))) {
    return castValue(cast.type);
  }
  return comparedValue(use, column?.name, profile);
};

const otherUse = uncast(() => "'sample_value'");

const USE_VALUES: Readonly<Record<ParameterRole, UseValue>> = {
  equality: comparisonUse,
  range: comparisonUse,
  lower: comparisonUse,
  upper: comparisonUse,
  limit: () => '100',
  offset: () => '0',
  element: uncast((profile) => (profile ? elementValue(profile) : "'44'")),
  array: (_parameter, profile) => (profile ? arrayValue(profile) : "'{}'"),
  pattern: () => PATTERN,
  // The column is the other operand, so a cast on the parameter says more about its type.
  shift: uncast((profile) => (profile && INTERVAL_SHIFTED_TYPES.has(profile.typeName) ? "'1 day'::interval" : '44')),
  instant: uncast(() => "'2023-01-01'::timestamp"),
  number: uncast(() => '44'),
  // Quoted, so Postgres reads it as the type of the other operand.
  modulo: uncast(() => "'44'"),
  // Postgres gives a NULL the type of the sibling branch.
  untyped: uncast(() => 'NULL'),
  condition: uncast(() => 'true'),
  // Postgres rejects a bare string as a sort or group item.
  key: uncast(() => "'sample_value'::text"),
  escape: uncast(() => "'!'"),
  other: otherUse,
};

/** The SQL to write in place of a parameter; `profile` is null when the column or its type is unknown. */
export function parameterValue(parameter: ParameterUse, profile: ColumnProfile | null): Sql {
  const { use, cast } = parameter;
  // `type '...'` takes a string constant only, so neither a `::` cast nor NULL can go there.
  if (cast?.literal) {
    const sample = profile?.typeName === cast.type ? sampleOf(profile) : undefined;
    return typeConstant(cast.type) ?? literal(sample ?? 'sample_value');
  }
  return USE_VALUES[use](parameter, profile);
}
