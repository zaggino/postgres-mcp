import type { ColumnProfile } from './column-profile.ts';
import type { SqlType } from './expressions.ts';
import { literal } from './literal.ts';
import type { ComparisonUse, ParameterUseKind, ParameterUse } from './parameter-uses.ts';
import { isComparisonUse, takesOperandType } from './parameter-uses.ts';
import type { ColumnKind } from './pg-types.ts';
import { catalogTypeName, columnKind, differsByInterval, integerRange } from './pg-types.ts';

function includesAny(text: string, needles: readonly string[]): boolean {
  return needles.some((needle) => text.includes(needle));
}

/**
 * A statistics value or a constant as a literal of the column's type, so its spelling cannot change the operator chosen.
 * Without a cast, Postgres reads the literal as the other operand's type.
 */
function columnLiteral(text: string | undefined, { cast }: ColumnProfile): string {
  return `${text === undefined ? 'NULL' : literal(text)}${cast ?? ''}`;
}

function firstNonNull(values: (string | null)[] | null): string | undefined {
  return values?.find((value) => value !== null) ?? undefined;
}

const FLOAT4_MAX = 3.4028235e38;
const INTEGER_PATTERN = /^-?\d+$/u;
const SAMPLE_TEXT = 'sample_value';
const SAMPLE_NUMBER = '44';
const QUOTED_SAMPLE_NUMBER = `'${SAMPLE_NUMBER}'`;
const SAMPLE_DATE = '2023-01-01';
const SAMPLE_SPAN = '1 day';
const SAMPLE_INTERVAL = `'${SAMPLE_SPAN}'::interval`;
const SAMPLE_PATTERN = "'%sample%'";
const EMPTY_ARRAY = '{}';

/** The built-in range and multirange types, none of which a scalar value can be cast to, with their empty values. */
const EMPTY_RANGES: ReadonlyMap<string, string> = new Map(
  ['int4', 'int8', 'num', 'date', 'ts', 'tstz'].flatMap((prefix) => [
    [`${prefix}range`, 'empty'],
    [`${prefix}multirange`, EMPTY_ARRAY],
  ])
);

/** A value each of these types accepts; of the other types without a kind of their own, only an enum has a known one. */
const OTHER_CONSTANTS: ReadonlyMap<string, string> = new Map([
  ['uuid', '00000000-0000-0000-0000-000000000000'],
  ['json', '{}'],
  ['jsonb', '{}'],
  ['tsquery', 'sample'],
  ['inet', '0.0.0.0'],
  ['cidr', '0.0.0.0/0'],
  ['money', SAMPLE_NUMBER],
  ['bytea', ''],
  ['citext', SAMPLE_TEXT],
  ['oid', '0'],
  ['macaddr', '00:00:00:00:00:00'],
  ['macaddr8', '00:00:00:00:00:00:00:00'],
  ['bit', '0'],
  ['varbit', '0'],
  ...EMPTY_RANGES,
]);

/**
 * Constants for a parameter inferred to have the type, before those of `KIND_DEFAULTS` and `OTHER_CONSTANTS`. A column
 * of one of these types without statistics is compared with NULL, so they are not in `OTHER_CONSTANTS`.
 */
const INFERRED_CONSTANTS: ReadonlyMap<string, string> = new Map([
  ['regconfig', 'simple'],
  ['regclass', 'pg_class'],
  ['jsonpath', '$'],
  ['tsvector', 'sample'],
  ['xml', ''],
  ['point', '(0,0)'],
  ['box', '(0,0),(1,1)'],
  ['line', '{1,0,0}'],
  ['lseg', '[(0,0),(1,1)]'],
  ['path', '((0,0),(1,1))'],
  ['polygon', '((0,0),(1,1))'],
  ['circle', '<(0,0),1>'],
]);

const NOON = '12:00:00';
/** Unquoted text, like `OTHER_CONSTANTS`. */
const KIND_DEFAULTS: Readonly<Record<Exclude<ColumnKind, 'other'>, Readonly<Record<ComparisonUse, string>>>> = {
  integer: { equality: SAMPLE_NUMBER, range: SAMPLE_NUMBER, lower: '10', upper: '20' },
  float: { equality: `${SAMPLE_NUMBER}.5`, range: `${SAMPLE_NUMBER}.5`, lower: '10.0', upper: '20.0' },
  interval: { equality: SAMPLE_SPAN, range: SAMPLE_SPAN, lower: SAMPLE_SPAN, upper: '2 days' },
  text: { equality: SAMPLE_TEXT, range: SAMPLE_TEXT, lower: 'm', upper: 'n' },
  temporal: { equality: SAMPLE_DATE, range: '2023-01-15', lower: SAMPLE_DATE, upper: '2023-01-31' },
  timeOfDay: { equality: NOON, range: NOON, lower: NOON, upper: NOON },
  boolean: { equality: 'true', range: 'true', lower: 'true', upper: 'true' },
};

/** The unquoted text of a constant the type accepts, or undefined for a type that has no safe one (an array type included). */
function constantOf(kind: ColumnKind, typeName: string, use: ComparisonUse): string | undefined {
  return kind === 'other' ? OTHER_CONSTANTS.get(typeName) : KIND_DEFAULTS[kind][use];
}

/** The constant of a type named by a cast; an array type has no safe one. */
function typeConstant({ type, isArray }: SqlType, use: ComparisonUse): string | undefined {
  return isArray ? undefined : constantOf(columnKind(type), type, use);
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
function boundSample(profile: ColumnProfile, use: 'lower' | 'upper'): string | undefined {
  const { commonVals, commonFreqs, histogramBounds } = profile;
  const isLower = use === 'lower';

  // Most common values are statistically the most relevant
  const mostCommon = commonVals?.[mostCommonIndex(commonVals, commonFreqs)];
  if (typeof mostCommon === 'string') {
    return commonValueBound(mostCommon, profile, isLower);
  }

  // Next, try histogram bounds focusing on central values
  if (histogramBounds && histogramBounds.length >= 3) {
    const value = histogramBound(histogramBounds, isLower);
    if (value !== null) {
      return value;
    }
  }

  // The first common value, when the frequencies do not line up with the values
  const firstCommon = firstNonNull(commonVals);
  return firstCommon === undefined ? undefined : commonValueBound(firstCommon, profile, isLower);
}

/** The value the statistics of a column give for a use. */
function statisticsText(profile: ColumnProfile, use: ComparisonUse): string | undefined {
  if (use === 'lower' || use === 'upper') {
    return boundSample(profile, use);
  }
  const { histogramBounds } = profile;
  // A range takes the middle of the histogram, so it matches part of the table.
  const middle = use === 'range' ? histogramBounds?.[Math.floor(histogramBounds.length / 2)] : undefined;
  return middle ?? sampleOf(profile);
}

/** The unquoted value for a column: from the statistics, else an enum's label or the type's constant, else undefined. */
function columnText(profile: ColumnProfile, use: ComparisonUse): string | undefined {
  const { elementType, firstLabel, kind, typeName } = profile;
  const constant = elementType === null ? (firstLabel ?? constantOf(kind, typeName, use)) : EMPTY_ARRAY;
  return statisticsText(profile, use) ?? constant;
}

/** Whether a value of the column's type can be written under a cast to `type`. */
function accepts({ type, isArray }: SqlType, profile: ColumnProfile, text: string | undefined): boolean {
  const typeName = catalogTypeName(type, isArray);
  const kind = columnKind(typeName);
  const compatible =
    typeName === profile.typeName ||
    kind === 'text' ||
    (kind !== 'other' && kind === profile.kind) ||
    (kind === 'float' && profile.kind === 'integer');
  if (compatible && typeName === 'float4') {
    // A float8 or numeric column can hold a value that is out of range for float4, which reads the infinities.
    return text?.endsWith('Infinity') === true || !(Math.abs(Number(text)) > FLOAT4_MAX);
  }
  if (!compatible || kind !== 'integer') {
    return compatible;
  }
  // A wider integer column can hold a value that is out of range for the cast.
  if (text === undefined || !INTEGER_PATTERN.test(text)) {
    return false;
  }
  const [min, max] = integerRange(typeName);
  const value = BigInt(text);
  return value >= min && value <= max;
}

/**
 * The unquoted value to write under a cast to `type`, or undefined for none. A comparison takes the column's value when
 * the cast accepts it, else the type's constant. Any other use says less about the column, so the constant goes first,
 * then a column value the cast accepts.
 */
function castText(type: SqlType, use: ParameterUseKind, profile: ColumnProfile | null): string | undefined {
  // The bounds of a BETWEEN need constants that differ; every other use, `range` included, takes the equality one.
  const constant = typeConstant(type, use === 'lower' || use === 'upper' ? use : 'equality');
  if (!takesOperandType(use) && use !== 'element') {
    if (constant !== undefined || !profile) {
      return constant;
    }
    const sample = sampleOf(profile);
    return accepts(type, profile, sample) ? sample : undefined;
  }
  // The value of an array column is a whole array, not one of its elements.
  if (!profile || (use === 'element' && profile.elementType !== null)) {
    return constant;
  }
  const text = columnText(profile, isComparisonUse(use) ? use : 'equality');
  return accepts(type, profile, text) ? text : constant;
}

/** A value for a parameter under a `::` cast, which types it, a NULL included. */
function castValue(type: SqlType, use: ParameterUseKind, profile: ColumnProfile | null): string {
  const text = castText(type, use, profile);
  return text === undefined ? 'NULL' : literal(text);
}

/** An array of one value of the column's type, to compare the column with. */
function arrayValue(profile: ColumnProfile, { cast }: ParameterUse): string {
  if (cast?.isArray) {
    return `ARRAY[${castValue({ type: cast.type, isArray: false }, 'equality', profile)}]`;
  }
  if (profile.cast !== undefined) {
    return `ARRAY[${columnLiteral(columnText(profile, 'equality'), profile)}]${profile.cast}[]`;
  }
  // `ARRAY[...]` without a cast is a text[], so the untyped form is an array literal.
  const sample = sampleOf(profile) ?? profile.firstLabel;
  return literal(sample === null ? [] : [sample]);
}

/** A value to compare with the elements of an array column. */
function elementValue({ typeName, elementType, elementLabel, elementCast }: ColumnProfile): string {
  // An enum has no constant of its own, and a NULL element would make the comparison match nothing.
  const value =
    elementLabel === null
      ? castValue({ type: elementType ?? typeName, isArray: false }, 'equality', null)
      : literal(elementLabel);
  // `ARRAY['41']` and `ARRAY[NULL]` are text[], so the element needs its own cast.
  return `${value}${elementCast ?? ''}`;
}

const NUMBER_WORDS: readonly string[] = [
  'amount',
  'price',
  'cost',
  'count',
  'num',
  'number',
  'qty',
  'quantity',
  'total',
  'sum',
  'avg',
  'value',
  'id',
];
const DATE_WORDS: readonly string[] = ['date', 'time', 'timestamp', 'created', 'updated', 'day'];
const STATUS_WORDS: readonly string[] = ['status', 'type', 'state'];
/** Searched for inside a name without `_`, such as `orderdate`. `day` is left out, as `holiday` holds it. */
const RUN_TOGETHER_DATE_WORDS: readonly string[] = ['date', 'time', 'created', 'updated'];

/** What a column's name says it holds; its `_` parts are compared whole, so `lifetime_value` is no time. */
function guessedContent(columnName: string): 'number' | 'date' | 'status' {
  const name = columnName.toLowerCase();
  const parts = name.split('_');
  const hasPart = (words: readonly string[]) => parts.some((part) => words.includes(part));
  const runTogether = parts.length === 1;
  // Ids go first: a name such as `candidateid` contains `date`.
  if (hasPart(NUMBER_WORDS) || name.endsWith('id')) {
    return 'number';
  }
  if (
    hasPart(DATE_WORDS) ||
    name.endsWith('_at') ||
    name.endsWith('_on') ||
    (runTogether && includesAny(name, RUN_TOGETHER_DATE_WORDS))
  ) {
    return 'date';
  }
  if (hasPart(STATUS_WORDS) || (runTogether && includesAny(name, STATUS_WORDS))) {
    return 'status';
  }
  return 'number';
}

/** A value guessed from the column's name, quoted so Postgres reads it as the type of the other operand. */
function guessedValue(columnName: string | undefined, use: ComparisonUse): string {
  const content = guessedContent(columnName ?? '');
  if (content === 'status') {
    return "'active'";
  }
  if (content === 'date') {
    return literal(use === 'upper' ? KIND_DEFAULTS.temporal.upper : SAMPLE_DATE);
  }
  if (use === 'lower') {
    return "'10'";
  }
  return use === 'upper' ? "'100'" : QUOTED_SAMPLE_NUMBER;
}

type UseValue = (profile: ColumnProfile | null, parameter: ParameterUse) => string;

/** How to write one use of a parameter. */
interface UseRule {
  /** Whether a cast on the parameter decides the value in place of `value`. */
  readonly castDecides: boolean;
  /** Whether Postgres is to be asked for the parameter's type when no cast gives one, by the column beside it. */
  readonly asksType: (profile: ColumnProfile | null) => boolean;
  readonly value: UseValue;
}

/** A use whose value a cast on the parameter decides, as it says more about the type than the use does. */
function underCast(value: UseValue): UseRule {
  return { castDecides: true, asksType: () => false, value };
}

/** A use whose value does not follow from a cast on the parameter alone. */
function ownValue(value: UseValue): UseRule {
  return { castDecides: false, asksType: () => false, value };
}

/** A use whose value depends on a type, which the column gives when there is one. */
function typed(rule: UseRule): UseRule {
  return { ...rule, asksType: (profile) => profile === null };
}

/** The element types that have a range type, by the name of that type. */
const RANGE_TYPES: ReadonlyMap<string, string> = new Map([
  ['int4', 'int4range'],
  ['int8', 'int8range'],
  ['numeric', 'numrange'],
  ['date', 'daterange'],
  ['timestamp', 'tsrange'],
  ['timestamptz', 'tstzrange'],
]);

/**
 * A value of a scalar type is contained in the unbounded range of it; any other has a container of its own type. A
 * scalar `cast` is that of the contained operand, as no parameter that holds something is cast to a scalar type.
 */
function containerValue(): UseRule {
  const equality = compared('equality');
  return ownValue((profile, parameter) => {
    const { cast } = parameter;
    // Only a `pg_catalog` type has a cast, and a type of another schema can share a built-in name.
    const columnType = profile?.cast === undefined ? undefined : profile.typeName;
    const contained = cast && !cast.isArray ? cast.type : columnType;
    const range = contained === undefined ? undefined : RANGE_TYPES.get(contained);
    if (range !== undefined) {
      return `'(,)'::"pg_catalog"."${range}"`;
    }
    return cast ? castValue(cast, 'container', profile) : equality.value(profile, parameter);
  });
}

/** `<<` and the like shift an integer or a bit string by a number of bits, and compare other types. */
function besideValue(): UseRule {
  const equality = compared('equality');
  return underCast((profile, parameter) => {
    const shifts =
      profile === null || profile.kind === 'integer' || profile.typeName === 'bit' || profile.typeName === 'varbit';
    return shifts ? QUOTED_SAMPLE_NUMBER : equality.value(profile, parameter);
  });
}

/** A date is shifted by a number of days, which keeps it a date. */
function shiftsByInterval(profile: ColumnProfile | null): boolean {
  return profile !== null && profile.typeName !== 'date' && differsByInterval(profile.typeName);
}

/** A use that compares the parameter with a column, or bounds it. */
function compared(use: ComparisonUse): UseRule {
  return underCast((profile, { column }) =>
    profile ? columnLiteral(columnText(profile, use), profile) : guessedValue(column?.name, use)
  );
}

/** Whether a column's type has operators that take no number: money, a range, an array or a point, say. */
function takesNoNumber(profile: ColumnProfile | null): boolean {
  return profile?.kind === 'other';
}

const SHIFT_VALUE: UseRule = {
  ...underCast((profile) => (shiftsByInterval(profile) ? SAMPLE_INTERVAL : SAMPLE_NUMBER)),
  asksType: (profile) => profile === null || takesNoNumber(profile),
};

const USE_VALUES: Readonly<Record<ParameterUseKind, UseRule>> = {
  equality: typed(compared('equality')),
  range: typed(compared('range')),
  lower: typed(compared('lower')),
  upper: typed(compared('upper')),
  container: typed(containerValue()),
  beside: typed(besideValue()),
  limit: ownValue(() => '100'),
  offset: ownValue(() => '0'),
  element: typed(underCast((profile) => (profile ? elementValue(profile) : QUOTED_SAMPLE_NUMBER))),
  array: ownValue((profile, parameter) => (profile ? arrayValue(profile, parameter) : literal(EMPTY_ARRAY))),
  path: ownValue(() => literal(EMPTY_ARRAY)),
  pattern: ownValue(() => SAMPLE_PATTERN),
  shift: SHIFT_VALUE,
  pairedShift: SHIFT_VALUE,
  // Postgres has no integer offset for a date frame.
  distance: typed(
    underCast((profile) => (profile && differsByInterval(profile.typeName) ? SAMPLE_INTERVAL : SAMPLE_NUMBER))
  ),
  instant: underCast(() => `${literal(SAMPLE_DATE)}::timestamp`),
  duration: underCast(() => SAMPLE_INTERVAL),
  number: { ...underCast(() => SAMPLE_NUMBER), asksType: takesNoNumber },
  // Postgres gives a NULL the type of the sibling branch.
  untyped: underCast(() => 'NULL'),
  condition: underCast(() => 'true'),
  // Postgres cannot type a parameter that is only tested for NULL.
  nullTest: underCast(() => QUOTED_SAMPLE_NUMBER),
  // Postgres rejects a bare string as a sort or group item.
  key: underCast(() => `${literal(SAMPLE_TEXT)}::text`),
  escape: ownValue(() => "'!'"),
  unit: ownValue(() => "'day'"),
  zone: ownValue(() => "'UTC'"),
  // Also a format that reads itself.
  numeral: underCast(() => "'99'"),
  // Postgres reads a quoted number as text and as a number, but not as an array, say. The type of the column does not say
  // what the operator takes beside it.
  other: { ...underCast(() => QUOTED_SAMPLE_NUMBER), asksType: (profile) => profile?.kind !== 'text' },
};

/** The SQL to write in place of a parameter; `profile` is null when the column or its type is unknown. */
export function parameterValue(parameter: ParameterUse, profile: ColumnProfile | null): string {
  const { use, cast, typedLiteral } = parameter;
  // `type '...'` takes a string constant only, so neither a `::` cast nor NULL can go there.
  if (typedLiteral && cast) {
    return literal(castText(cast, use, profile) ?? SAMPLE_TEXT);
  }
  const { castDecides, value } = USE_VALUES[use];
  return cast && castDecides ? castValue(cast, use, profile) : value(profile, parameter);
}

/** Whether Postgres is to be asked for the parameter's type. */
export function needsInferredType({ use, cast }: ParameterUse, profile: ColumnProfile | null): boolean {
  return !cast && USE_VALUES[use].asksType(profile);
}

/**
 * The text of a value whose type Postgres inferred. The inferred type has no length or precision, and Postgres rejects
 * a value that is too long for the column an INSERT or UPDATE writes it to. The text and the number are therefore ones
 * that fit nearly every column. A bit(n) column takes only n bits, so that type has no such value but NULL.
 */
function inferredText(type: ColumnProfile, use: ParameterUseKind): string | undefined {
  const { cast, elementType, firstLabel, kind, typeName } = type;
  // The bounds of a BETWEEN need constants that differ.
  if (use !== 'lower' && use !== 'upper') {
    if (kind === 'text') {
      return '';
    }
    // Also in range as a month, a scale or a fraction, which a function argument often is.
    if (kind === 'integer' || kind === 'float') {
      return '1';
    }
  }
  // Only a `pg_catalog` type has a cast, and an enum or an extension type can share the name of a built-in one.
  if (cast === undefined && firstLabel === null && elementType === null && kind === 'other') {
    return undefined;
  }
  if (cast !== undefined && typeName === 'bit') {
    return undefined;
  }
  const constant = cast === undefined ? undefined : INFERRED_CONSTANTS.get(typeName);
  return constant ?? columnText(type, isComparisonUse(use) ? use : 'equality');
}

/**
 * The value of a parameter whose type Postgres inferred. That is the type of the parameter itself, not of an operand
 * beside it, so the rules of `USE_VALUES` do not apply.
 */
export function inferredValue({ use }: ParameterUse, type: ColumnProfile): string {
  return columnLiteral(inferredText(type, use), type);
}
