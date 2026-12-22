import { errorMessage } from '../errors.ts';
import { isJsonObject } from '../json.ts';
import { log } from '../log.ts';
import type { CatalogColumns } from './catalog-columns.ts';
import * as cell from './cells.ts';
import { collectColumns, TableAliasVisitor } from './column-collector.ts';
import type { Identifier } from './literal.ts';
import { identifier, literal } from './literal.ts';
import { AstNode, parseSql } from './pg-ast.ts';
import type { SqlExecutor } from './safe-sql.ts';
import { SafeSqlDriver } from './safe-sql.ts';
import type { Row } from './sql-driver.ts';
import { parseArrayLiteral } from './type-parsers.ts';

/** SQL text written by this module, not read from the database. */
type Sql = string;

/** How a column's values are written, classified once from the column's type. */
type ColumnKind = 'integer' | 'float' | 'interval' | 'text' | 'temporal' | 'boolean' | 'other';

/** The pg_stats statistics of a column that parameter replacement uses; a list is absent when pg has none. */
interface ColumnStats {
  kind: ColumnKind;
  /** The column's type, which every statistics value is cast to. */
  type: Identifier;
  /** Raw text of each element; null is a NULL element. */
  commonVals: (string | null)[] | null;
  /** Frequencies of `commonVals`, in the same order. */
  commonFreqs: number[] | null;
  histogramBounds: (string | null)[] | null;
}
type TableColumns = ReadonlyMap<string, Iterable<string>>;

/** The tables, columns and aliases of the query being bound; alias keys are lowercased. */
interface Scope {
  tableColumns: Map<string, Set<string>>;
  /** Qualifier to table key: each table's relname, overwritten by the aliases. */
  aliases: ReadonlyMap<string, string>;
}

function emptyScope(): Scope {
  return { tableColumns: new Map(), aliases: new Map() };
}

/** What the text before a parameter says about the comparison it takes part in. */
interface OperatorContext {
  lowered: string;
  isEquality: boolean;
  isRange: boolean;
  isLike: boolean;
}

const PARAM_PATTERN = /\$\d+/gu;
const HAS_PARAM_PATTERN = /\$\d+/u;
const WHITESPACE_PATTERN = /\s+/u;
const IDENT_CHAR = String.raw`[\p{L}\p{N}_$]`;
const IDENT = String.raw`[\p{L}_]${IDENT_CHAR}*`;
const BETWEEN_PATTERN = new RegExp(
  String.raw`(?<column>${IDENT}(?:\.${IDENT})?)\s+between\s+\$(?<first>\d+)\s+and\s+\$(?<second>\d+)`,
  'dgiu'
);
const COMPARISON_PARAM_PATTERN = new RegExp(String.raw`(?<column>${IDENT})\s*(?<op>[=<>])\s*\$\d+`, 'giu');
const CLAUSE_BOUNDARY_PATTERN = /\swhere\s|\sand\s|\sor\s|[,(]/giu;
/** What may follow a column name for a parameter to belong to it. */
const COLUMN_PARAM_TAIL = String.raw`(?:\s*(?:=|>=|<=|>|<)\s*\$\d+|\s+in\s+\([^)]*\$\d+[^)]*\)|\s+like\s+\$\d+|\s+between\s+\$\d+\s+and\s+\$\d+)`;

/** `RegExp.escape`, which the ES2024 lib types lack. */
function escapeRegExp(text: string): string {
  return text.replaceAll(/[\\^$.*+?()[\]{}|]/gu, String.raw`\$&`);
}

function hasParam(text: string): boolean {
  return HAS_PARAM_PATTERN.test(text);
}

/** A statistics value as a literal cast to the column's type, so its spelling cannot change the operator chosen. */
function typedLiteral(value: string, type: Identifier): Sql {
  return `${literal(value)}::${type.toSql()}`;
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

function toColumnStats(row: Row): ColumnStats {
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

function includesAny(text: string, needles: readonly string[]): boolean {
  return needles.some((needle) => text.includes(needle));
}

/** Operator context from the text before a parameter, lowercased once. */
function operatorContext(text: string): OperatorContext {
  const lowered = text.toLowerCase();
  return {
    lowered,
    isEquality: lowered.includes('=') && !lowered.includes('!=') && !lowered.includes('<>'),
    isRange: includesAny(lowered, ['>', '<', 'between']),
    isLike: lowered.includes('like'),
  };
}

/** `replace` with a callback that receives the pattern's named groups. */
function replaceWithGroups(
  text: string,
  pattern: RegExp,
  replacer: (groups: Readonly<Record<string, string | undefined>>) => string
): string {
  return text.replace(pattern, (...args: unknown[]) => {
    const groups: Record<string, string | undefined> = {};
    const last = args.at(-1);
    if (isJsonObject(last)) {
      for (const [name, value] of Object.entries(last)) {
        groups[name] = typeof value === 'string' ? value : undefined;
      }
    }
    return replacer(groups);
  });
}

/** Replace parameters based on column name context. */
function contextReplace(colName: string, op: string): Sql {
  const name = colName.toLowerCase();
  if (name.endsWith('id')) {
    return `${colName} ${op} 46`;
  }
  if (includesAny(name, ['date', 'time', 'created', 'updated'])) {
    return `${colName} ${op} '2023-01-01'`;
  }
  if (includesAny(name, ['amount', 'price', 'cost', 'count', 'num', 'qty'])) {
    return `${colName} ${op} 46.5`;
  }
  if (includesAny(name, ['status', 'type', 'state'])) {
    return `${colName} ${op} 'active'`;
  }
  return `${colName} ${op} 'sample_value'`;
}

/** Fallback generic parameter replacement when catalog lookup fails. */
function replaceParametersGeneric(query: string): Sql {
  return replaceWithGroups(query.replaceAll(/like\s+\$\d+/giu, "like '%'"), COMPARISON_PARAM_PATTERN, (groups) =>
    contextReplace(groups.column ?? '', groups.op ?? '=')
  )
    .replaceAll(/(?<num>\d+) and \$\d+/giu, '$<num> and 100')
    .replaceAll(/\$\d+ and (?<num>\d+)/giu, '1 and $<num>')
    .replaceAll(/>\s*\$\d+/gu, '> 1')
    .replaceAll(/<\s*\$\d+/gu, '< 100')
    .replaceAll(/[=]\s*\$\d+\b/gu, '= 45')
    .replaceAll(/\$\d+/gu, "'sample_value'");
}

/** The LIMIT / INTERVAL / OFFSET rewrites, in the order that prevents clashes. */
function replaceStaticPatterns(query: string): string {
  return (
    query
      // LIMIT clauses are always replaced with integers
      .replaceAll(/limit\s+\$\d+/giu, 'limit 100')
      // Static INTERVAL expressions
      .replaceAll(/interval\s+'\d+\s+(?<unit>[a-z]+)'/giu, "interval '2 $<unit>'")
      // Parameterized INTERVAL expressions (INTERVAL $1)
      .replaceAll(/interval\s+\$\d+/giu, "interval '2 days'")
      // OFFSET clauses
      .replaceAll(/offset\s+\$\d+/giu, 'offset 0')
  );
}

const INT2_RANGE = [-32_768n, 32_767n] as const;
const INT4_RANGE = [-2_147_483_648n, 2_147_483_647n] as const;
const INT8_RANGE = [-(2n ** 63n), 2n ** 63n - 1n] as const;
const FLOAT4_MAX = 3.4028235e38;
const INTEGER_PATTERN = /^-?\d+$/u;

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
  const typeName = stats.type.parts.at(-1) ?? '';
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

/** Very conservative defaults as a last resort. */
function defaultBound(kind: ColumnKind, isLower: boolean): Sql {
  switch (kind) {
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
      return isLower ? "'2023-01-01'" : "'2023-01-31'";
    }
    case 'boolean': {
      return 'true';
    }
    case 'text':
    case 'other': {
      return isLower ? "'m'" : "'n'";
    }
    default: {
      return isLower ? "'m'" : "'n'";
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
  return defaultBound(stats.kind, isLower);
}

/** The text from the nearest preceding clause boundary up to the parameter. */
function precedingContext(query: string, paramPosition: number): string {
  const before = query.slice(0, paramPosition);
  let clauseStart = [...before.matchAll(CLAUSE_BOUNDARY_PATTERN)].at(-1)?.index ?? -1;
  if (clauseStart === -1) {
    clauseStart = Math.max(0, paramPosition - 100);
  }
  return query.slice(clauseStart, paramPosition + 2);
}

function stringReplacement(stats: ColumnStats, isLike: boolean): Sql {
  if (isLike) {
    return "'%test%'";
  }
  const sample = firstNonNull(stats.commonVals);
  return sample === undefined ? "'sample_value'" : typedLiteral(sample, stats.type);
}

function numericReplacement(stats: ColumnStats, context: OperatorContext): Sql {
  const commonVals = stats.commonVals ?? [];
  const histogramBounds = stats.histogramBounds ?? [];
  let value: string | null | undefined;
  if (histogramBounds.length > 0 && context.isRange) {
    // For range queries, use a value in the middle
    if (histogramBounds.length > 1) {
      value = histogramBounds[Math.floor(histogramBounds.length / 2)];
    }
  } else if (commonVals.length > 0 && context.isEquality) {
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

/** The column named in a BETWEEN, spelled as the collector spells it, with its table when the query's scope has it. */
function findBetweenColumn(scope: Scope, columnRef: string): { colName: string; tableName: string | undefined } {
  const { tableColumns, aliases } = scope;
  const spelled = (columns: Iterable<string>, wanted: string) =>
    [...columns].find((name) => name.toLowerCase() === wanted) ?? wanted;

  if (columnRef.includes('.')) {
    const [alias = '', wanted = ''] = columnRef.toLowerCase().split('.');
    const target = (aliases.get(alias) ?? alias).toLowerCase();
    for (const [table, columns] of tableColumns) {
      if (table.toLowerCase() === target) {
        return { tableName: table, colName: spelled(columns, wanted) };
      }
    }
    return { tableName: undefined, colName: wanted };
  }
  const wanted = columnRef.toLowerCase();
  for (const [table, columns] of tableColumns) {
    const found = [...columns].find((name) => name.toLowerCase() === wanted);
    if (found !== undefined) {
      return { tableName: table, colName: found };
    }
  }
  return { tableName: undefined, colName: columnRef };
}

/** The text with each placeholder that has a replacement (keyed by its offset) replaced; inserted text is not rescanned. */
function spliceParams(text: string, replacements: ReadonlyMap<number, Sql>): string {
  return text.replaceAll(PARAM_PATTERN, (param: string, offset: number) => replacements.get(offset) ?? param);
}

/** The parameters are the schema and table name the catalog resolved, and the column: schema and table are matched, never the bare name. */
const STATS_QUERY = `
            SELECT col.udt_schema AS type_schema,
                   col.udt_name AS type_name,
                   s.most_common_vals AS common_vals,
                   s.most_common_freqs AS common_freqs,
                   s.histogram_bounds
            FROM pg_catalog.pg_stats s
            JOIN information_schema.columns col
              ON col.table_schema = s.schemaname AND col.table_name = s.tablename AND col.column_name = s.attname
            WHERE s.schemaname = {} AND s.tablename = {} AND s.attname = {}
            `;

/** Replaces parameter placeholders with values based on column statistics. */
export class SqlBindParams {
  private readonly sqlDriver: SqlExecutor;
  private readonly columnStatsCache = new Map<string, ColumnStats | null>();

  private readonly catalogColumns: CatalogColumns;

  constructor(sqlDriver: SqlExecutor, catalogColumns: CatalogColumns) {
    this.sqlDriver = sqlDriver;
    this.catalogColumns = catalogColumns;
  }

  /**
   * Replace parameter placeholders with appropriate values based on column
   * statistics. This handles queries from pg_stat_statements where literals
   * have been replaced with $1, $2, etc.
   */
  async replaceParameters(query: string): Promise<string> {
    if (!hasParam(query)) {
      return query;
    }

    const text = replaceStaticPatterns(query);
    if (!hasParam(text)) {
      return text;
    }

    const scope = await this.parseScope(query);
    const replacements = await this.bindBetweenParams(text, scope);
    if (scope.tableColumns.size === 0) {
      const bound = spliceParams(text, replacements);
      return hasParam(bound) ? replaceParametersGeneric(bound) : bound;
    }

    for (const match of text.matchAll(PARAM_PATTERN)) {
      if (!replacements.has(match.index)) {
        replacements.set(match.index, await this.bindParam(precedingContext(text, match.index), scope.tableColumns));
      }
    }
    return spliceParams(text, replacements);
  }

  /** BETWEEN clauses are special cases: both bounds come from statistics. Keyed by placeholder offset in `text`. */
  private async bindBetweenParams(text: string, scope: Scope): Promise<Map<number, Sql>> {
    const replacements = new Map<number, Sql>();
    for (const match of text.matchAll(BETWEEN_PATTERN)) {
      const { column = '' } = match.groups ?? {};
      const first = match.indices?.groups?.first;
      const second = match.indices?.groups?.second;
      if (!(first && second)) {
        continue;
      }
      const { tableName, colName } = findBetweenColumn(scope, column);

      // Default numeric bounds if statistics not available
      let lower: Sql = '10';
      let upper: Sql = '100';
      if (tableName && colName) {
        const stats = await this.getColumnStatistics(tableName, colName);
        if (stats) {
          lower = boundValues(stats, true);
          upper = boundValues(stats, false);
        }
      }
      // The offsets are of the digits; the placeholder starts at its `$`.
      replacements.set(first[0] - 1, lower);
      replacements.set(second[0] - 1, upper);
    }
    return replacements;
  }

  /** The value for one placeholder, from the statistics of the column it is compared with. */
  private async bindParam(precedingText: string, tableColumns: TableColumns): Promise<Sql> {
    const context = operatorContext(precedingText);
    const columnInfo = this.identifyParameterColumn(precedingText, tableColumns);
    const stats = columnInfo ? await this.getColumnStatistics(columnInfo[0], columnInfo[1]) : null;
    return stats ? this.getReplacementValue(stats, context) : this.getGenericReplacement(context);
  }

  /** Identify which column a parameter likely belongs to based on context. */
  private identifyParameterColumn(context: string, tableColumns: TableColumns): [string, string] | undefined {
    for (const [table, columns] of tableColumns) {
      for (const column of columns) {
        const pattern = new RegExp(String.raw`(?<!${IDENT_CHAR})"?${escapeRegExp(column)}"?${COLUMN_PARAM_TAIL}`, 'iu');
        if (pattern.test(context)) {
          return [table, column];
        }
      }
    }
    return undefined;
  }

  /** Statistics for a column from pg_stats (cached, including misses). */
  private async getColumnStatistics(tableName: string, columnName: string): Promise<ColumnStats | null> {
    const cacheKey = `${tableName}.${columnName}`;
    const cached = this.columnStatsCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const stats = await this.loadColumnStatistics(tableName, columnName);
    this.columnStatsCache.set(cacheKey, stats);
    return stats;
  }

  private async loadColumnStatistics(tableName: string, columnName: string): Promise<ColumnStats | null> {
    try {
      const table = await this.catalogColumns.table(tableName);
      if (!table) {
        return null;
      }
      const [row] = await SafeSqlDriver.executeParamQuery(this.sqlDriver, STATS_QUERY, [
        table.schema,
        table.relname,
        columnName,
      ]);
      return row ? toColumnStats(row) : null;
    } catch (error) {
      log('WARNING', `Error getting column statistics for ${tableName}.${columnName}: ${errorMessage(error)}`);
      return null;
    }
  }

  /** A replacement value based on column statistics. */
  private getReplacementValue(stats: ColumnStats, context: OperatorContext): Sql {
    switch (stats.kind) {
      case 'text': {
        return stringReplacement(stats, context.isLike);
      }
      case 'integer':
      case 'float':
      case 'interval': {
        return numericReplacement(stats, context);
      }
      case 'temporal': {
        return context.isRange ? "'2023-01-15'" : "'2023-01-01'";
      }
      case 'boolean': {
        return 'true';
      }
      case 'other': {
        return "'sample_value'";
      }
      default: {
        return "'sample_value'";
      }
    }
  }

  /** A generic replacement when the specific column type is unknown. */
  private getGenericReplacement(context: OperatorContext): Sql {
    const { lowered } = context;

    if (lowered.split(WHITESPACE_PATTERN).some((word) => ['date', 'timestamp', 'time'].includes(word))) {
      return "'2023-01-01'";
    }
    if (includesAny(lowered, ['id', 'key', 'code', 'num'])) {
      return '43';
    }
    if (context.isLike) {
      return "'%sample%'";
    }
    if (includesAny(lowered, ['amount', 'price', 'cost', 'fee'])) {
      return '99.99';
    }
    if (includesAny(lowered, ['=', '>', '<'])) {
      return '44';
    }
    return "'sample_value'";
  }

  /** The tables, columns and aliases of a SELECT, from one parse; empty for anything else or on a parse failure. */
  private async parseScope(query: string): Promise<Scope> {
    try {
      const { stmts } = await parseSql(query);
      const stmt = AstNode.from(stmts[0]?.stmt);
      if (!stmt?.is('SelectStmt')) {
        return emptyScope();
      }
      const aliasVisitor = new TableAliasVisitor();
      aliasVisitor.visit(stmt);
      const tableColumns = await this.extractStmtColumns(stmt);
      const resolved = await this.catalogColumns.tables([...tableColumns.keys(), ...aliasVisitor.aliases.values()]);
      // tableColumns is keyed by canonical names, so the qualifiers map to them: a table's relname (the first of that
      // name wins), then the aliases, which hide the relname of their table
      const aliases = new Map<string, string>();
      for (const key of tableColumns.keys()) {
        const relname = resolved.get(key)?.relname.toLowerCase();
        if (relname !== undefined && !aliases.has(relname)) {
          aliases.set(relname, key);
        }
      }
      for (const [alias, table] of aliasVisitor.aliases) {
        aliases.set(alias.toLowerCase(), resolved.get(table)?.key ?? table);
      }
      return { tableColumns, aliases };
    } catch {
      log('WARNING', 'Error extracting columns from query');
      return emptyScope();
    }
  }

  /** Extract columns from a SELECT query, keyed by table. */
  async extractColumns(query: string): Promise<Map<string, Set<string>>> {
    return (await this.parseScope(query)).tableColumns;
  }

  /** Extract columns from a parsed SelectStmt; an unqualified column goes to the tables of its scope that have it. */
  private async extractStmtColumns(stmt: AstNode): Promise<Map<string, Set<string>>> {
    try {
      const { columns } = await collectColumns(stmt, this.catalogColumns);
      return new Map([...columns].map(([table, roles]) => [table, new Set(roles.keys())]));
    } catch {
      log('WARNING', `Error extracting columns from query: ${stmt.type}`);
      return new Map();
    }
  }
}
