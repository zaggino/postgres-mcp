import { errorMessage } from '../errors.ts';
import { isJsonObject } from '../json.ts';
import { log } from '../log.ts';
import * as cell from './cells.ts';
import { ColumnCollector, TableAliasVisitor } from './column-collector.ts';
import type { Identifier } from './literal.ts';
import { identifier, literal } from './literal.ts';
import { AstNode, parseSql } from './pg-ast.ts';
import type { SqlExecutor } from './safe-sql.ts';
import { SafeSqlDriver } from './safe-sql.ts';
import type { Row } from './sql-driver.ts';
import { parseArrayLiteral } from './type-parsers.ts';

/** SQL text written by this module, not read from the database. */
type Sql = string;

/** The pg_stats statistics of a column that parameter replacement uses; a list is absent when pg has none. */
interface ColumnStats {
  /** information_schema data type, lowercased. */
  dataType: string;
  /** The column's type, which every statistics value is cast to. */
  type: Identifier;
  /** Raw text of each element; null is a NULL element. */
  commonVals: (string | null)[] | null;
  /** Frequencies of `commonVals`, in the same order. */
  commonFreqs: number[] | null;
  histogramBounds: (string | null)[] | null;
}
type TableColumns = ReadonlyMap<string, Iterable<string>>;

const PARAM_PATTERN = /\$\d+/gu;
const HAS_PARAM_PATTERN = /\$\d+/u;
const WHITESPACE_PATTERN = /\s+/u;
const IDENT = String.raw`[\p{L}_][\p{L}\p{N}_$]*`;
const BETWEEN_PATTERN = new RegExp(
  String.raw`(?<column>${IDENT}(?:\.${IDENT})?)\s+between\s+\$(?<first>\d+)\s+and\s+\$(?<second>\d+)`,
  'giu'
);
const EQUALS_PARAM_PATTERN = new RegExp(String.raw`(?<column>${IDENT})\s*=\s*\$\d+`, 'giu');
const LESS_PARAM_PATTERN = new RegExp(String.raw`(?<column>${IDENT})\s*<\s*\$\d+`, 'giu');
const GREATER_PARAM_PATTERN = new RegExp(String.raw`(?<column>${IDENT})\s*>\s*\$\d+`, 'giu');
const CLAUSE_BOUNDARY_PATTERN = /\swhere\s|\sand\s|\sor\s|[,(]/giu;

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

/** A pg_stats anyarray column is raw `{a,b}` text; NULL, or anything but a flat list, means no usable statistics. */
function parseStatList(raw: string | null): (string | null)[] | null {
  if (raw === null) {
    return null;
  }
  try {
    const parsed: unknown = parseArrayLiteral(raw, ',', (value) => value);
    if (Array.isArray(parsed)) {
      const items: unknown[] = parsed;
      const texts: (string | null)[] = [];
      for (const item of items) {
        if (item !== null && typeof item !== 'string') {
          return null;
        }
        texts.push(item);
      }
      return texts;
    }
  } catch {
    // A malformed array has no usable statistics.
  }
  return null;
}

function toColumnStats(row: Row): ColumnStats {
  return {
    dataType: cell.text(row, 'data_type').toLowerCase(),
    type: identifier(cell.text(row, 'type_schema'), cell.text(row, 'type_name')),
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
function contextReplace(colName: string, op: string): string {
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
function replaceParametersGeneric(query: string): string {
  const withEquals = replaceWithGroups(
    query.replaceAll(/like\s+\$\d+/giu, "like '%'"),
    EQUALS_PARAM_PATTERN,
    (groups) => contextReplace(groups.column ?? '', '=')
  );
  const withLess = replaceWithGroups(withEquals, LESS_PARAM_PATTERN, (groups) =>
    contextReplace(groups.column ?? '', '<')
  );
  return replaceWithGroups(withLess, GREATER_PARAM_PATTERN, (groups) => contextReplace(groups.column ?? '', '>'))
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

const INTEGER_TYPES = new Set(['int2', 'int4', 'int8']);
const FLOAT_TYPES = new Set(['float4', 'float8', 'numeric']);

/** A small +/- adjustment (5%, 1 around zero) around the most common value, by the column's type. */
function commonValueBound(mostCommon: string, typeName: string, isLower: boolean): string {
  if (INTEGER_TYPES.has(typeName)) {
    const value = BigInt(mostCommon);
    const adjustment = value === 0n ? 1n : (value < 0n ? -value : value) / 20n;
    return String(isLower ? value - adjustment : value + adjustment);
  }
  if (FLOAT_TYPES.has(typeName)) {
    const value = Number(mostCommon);
    if (!Number.isFinite(value)) {
      return mostCommon;
    }
    const adjustment = value === 0 ? 1 : Math.abs(value) * 0.05;
    return String(isLower ? value - adjustment : value + adjustment);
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
function defaultBound(dataType: string, isLower: boolean): Sql {
  if (dataType.includes('int') || ['smallint', 'integer', 'bigint'].includes(dataType)) {
    return isLower ? '10' : '20';
  }
  if (['numeric', 'decimal', 'real', 'double precision', 'float'].includes(dataType)) {
    return isLower ? '10.0' : '20.0';
  }
  if (dataType.includes('date') || dataType.includes('time')) {
    return isLower ? "'2023-01-01'" : "'2023-01-31'";
  }
  if (dataType === 'boolean') {
    return 'true';
  }
  return isLower ? "'m'" : "'n'";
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
  const typeName = type.parts.at(-1) ?? '';
  const bound = (value: string) => typedLiteral(commonValueBound(value, typeName, isLower), type);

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
  return defaultBound(stats.dataType, isLower);
}

/** Aliases (including the table name itself) of a table in the query. */
async function getTableAliases(query: string, tableName: string): Promise<string[]> {
  try {
    const { stmts } = await parseSql(query);
    const [first] = stmts;
    if (!first) {
      return [tableName];
    }
    const aliasVisitor = new TableAliasVisitor();
    aliasVisitor.visit(AstNode.from(first.stmt));

    const aliases = [tableName];
    for (const [alias, table] of aliasVisitor.aliases) {
      if (table.toLowerCase() === tableName.toLowerCase()) {
        aliases.push(alias);
      }
    }
    return aliases;
  } catch (error) {
    log('WARNING', `Error extracting table aliases: ${errorMessage(error)}`);
    return [tableName];
  }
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

function numericReplacement(stats: ColumnStats, context: { isEquality: boolean; isRange: boolean }): Sql {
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
  return stats.dataType.includes('int') ? '41' : '41.5';
}

const STATS_QUERY = `
            SELECT
                data_type,
                udt_schema as type_schema,
                udt_name as type_name,
                most_common_vals as common_vals,
                most_common_freqs as common_freqs,
                histogram_bounds
            FROM pg_stats
            JOIN information_schema.columns
                ON pg_stats.schemaname = information_schema.columns.table_schema
                AND pg_stats.tablename = information_schema.columns.table_name
                AND pg_stats.attname = information_schema.columns.column_name
            WHERE pg_stats.tablename = {}
            AND pg_stats.attname = {}
            `;

/** Replaces parameter placeholders with values based on column statistics. */
export class SqlBindParams {
  private readonly sqlDriver: SqlExecutor;
  private readonly columnStatsCache = new Map<string, ColumnStats | null>();

  constructor(sqlDriver: SqlExecutor) {
    this.sqlDriver = sqlDriver;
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

    const staticallyReplaced = replaceStaticPatterns(query);
    if (!hasParam(staticallyReplaced)) {
      return staticallyReplaced;
    }

    const modifiedQuery = await this.bindBetweenParams(query, staticallyReplaced);

    // Now handle remaining parameters normally
    const paramMatches = [...modifiedQuery.matchAll(PARAM_PATTERN)];
    if (paramMatches.length === 0) {
      return modifiedQuery;
    }

    const tableColumns = await this.extractColumns(query);
    if (tableColumns.size === 0) {
      return replaceParametersGeneric(modifiedQuery);
    }
    return await this.bindRemainingParams(modifiedQuery, paramMatches, tableColumns);
  }

  /** BETWEEN clauses are special cases: both bounds come from statistics. */
  private async bindBetweenParams(query: string, modifiedQuery: string): Promise<string> {
    let result = modifiedQuery;
    // Scan the working text, splicing over each matched span only and resuming after the inserted text.
    const pattern = new RegExp(BETWEEN_PATTERN.source, BETWEEN_PATTERN.flags);
    let scanFrom = 0;
    for (;;) {
      pattern.lastIndex = scanFrom;
      const match = pattern.exec(result);
      if (!match) {
        break;
      }
      const { column } = match.groups ?? {};
      if (!column) {
        scanFrom = match.index + match[0].length;
        continue;
      }
      const { tableName, colName } = await this.findBetweenColumn(query, column);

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

      // Replace both parameters in the BETWEEN clause
      const replacement = `${column} between ${lower} and ${upper}`;
      result = result.slice(0, match.index) + replacement + result.slice(match.index + match[0].length);
      scanFrom = match.index + replacement.length;
    }
    return result;
  }

  /** Resolves `alias.col` through the query's aliases, or `col` by its tables. */
  private async findBetweenColumn(
    query: string,
    columnRef: string
  ): Promise<{ colName: string; tableName: string | undefined }> {
    const tableColumns = await this.extractColumns(query);
    if (columnRef.includes('.')) {
      const [alias = '', colName = ''] = columnRef.toLowerCase().split('.');
      const aliasLists = await Promise.all(
        [...tableColumns.keys()].map(
          async (tbl) => [tbl, (await getTableAliases(query, tbl)).map((name) => name.toLowerCase())] as const
        )
      );
      const found = aliasLists.find(([, aliases]) => aliases.includes(alias));
      return { tableName: found?.[0], colName };
    }
    const wanted = columnRef.toLowerCase();
    for (const [tbl, cols] of tableColumns) {
      const found = [...cols].find((name) => name.toLowerCase() === wanted);
      if (found !== undefined) {
        return { tableName: tbl, colName: found };
      }
    }
    return { tableName: undefined, colName: columnRef };
  }

  /** Replaces each remaining `$n`, last first so earlier positions stay valid. */
  private async bindRemainingParams(
    query: string,
    paramMatches: RegExpExecArray[],
    tableColumns: TableColumns
  ): Promise<string> {
    let modifiedQuery = query;
    for (const match of paramMatches.reverse()) {
      const precedingText = precedingContext(modifiedQuery, match.index);

      // Try to identify which column this parameter belongs to
      let replacement: string;
      const columnInfo = this.identifyParameterColumn(precedingText, tableColumns);
      if (columnInfo) {
        const [tableName, columnName] = columnInfo;
        const stats = await this.getColumnStatistics(tableName, columnName);
        replacement = stats
          ? this.getReplacementValue(stats, precedingText)
          : this.getGenericReplacement(precedingText);
      } else {
        replacement = this.getGenericReplacement(precedingText);
      }

      modifiedQuery =
        modifiedQuery.slice(0, match.index) + replacement + modifiedQuery.slice(match.index + match[0].length);
    }
    return modifiedQuery;
  }

  /** Identify which column a parameter likely belongs to based on context. */
  identifyParameterColumn(context: string, tableColumns: TableColumns): [string, string] | undefined {
    for (const [table, columns] of tableColumns) {
      for (const column of columns) {
        const name = String.raw`(?<![\p{L}\p{N}_$])"?${escapeRegExp(column)}"?`;
        const patterns = [
          String.raw`${name}\s*=\s*\$\d+`,
          String.raw`${name}\s+in\s+\([^)]*\$\d+[^)]*\)`,
          String.raw`${name}\s+like\s+\$\d+`,
          String.raw`${name}\s*>\s*\$\d+`,
          String.raw`${name}\s*<\s*\$\d+`,
          String.raw`${name}\s*>=\s*\$\d+`,
          String.raw`${name}\s*<=\s*\$\d+`,
          String.raw`${name}\s+between\s+\$\d+\s+and\s+\$\d+`,
        ];
        if (patterns.some((pattern) => new RegExp(pattern, 'iu').test(context))) {
          return [table, column];
        }
      }
    }
    return undefined;
  }

  /** Statistics for a column from pg_stats (cached, including misses). */
  async getColumnStatistics(tableName: string, columnName: string): Promise<ColumnStats | null> {
    const cacheKey = `${tableName}.${columnName}`;
    const cached = this.columnStatsCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    try {
      const result = await SafeSqlDriver.executeParamQuery(this.sqlDriver, STATS_QUERY, [tableName, columnName]);
      const [row] = result;
      if (!row) {
        this.columnStatsCache.set(cacheKey, null);
        return null;
      }

      const stats = toColumnStats(row);
      this.columnStatsCache.set(cacheKey, stats);
      return stats;
    } catch (error) {
      log('WARNING', `Error getting column statistics for ${tableName}.${columnName}: ${errorMessage(error)}`);
      this.columnStatsCache.set(cacheKey, null);
      return null;
    }
  }

  /** A replacement value based on column statistics. */
  getReplacementValue(stats: ColumnStats, context: string): string {
    const { dataType } = stats;

    // Detect query operator context
    const isEquality = context.includes('=') && !context.includes('!=') && !context.includes('<>');
    const isRange = includesAny(context.toLowerCase(), ['>', '<', '>=', '<=', 'between']);

    if (dataType.includes('char') || dataType === 'text') {
      return stringReplacement(stats, context.toLowerCase().includes('like'));
    }
    if (dataType.includes('int') || ['numeric', 'decimal', 'real', 'double precision'].includes(dataType)) {
      return numericReplacement(stats, { isEquality, isRange });
    }
    if (dataType.includes('date') || dataType.includes('time')) {
      return isRange ? "'2023-01-15'" : "'2023-01-01'";
    }
    if (dataType === 'boolean') {
      return 'true';
    }
    return "'sample_value'";
  }

  /** A generic replacement when the specific column type is unknown. */
  getGenericReplacement(context: string): string {
    const lowered = context.toLowerCase();

    if (lowered.split(WHITESPACE_PATTERN).some((word) => ['date', 'timestamp', 'time'].includes(word))) {
      return "'2023-01-01'";
    }
    if (includesAny(lowered, ['id', 'key', 'code', 'num'])) {
      return '43';
    }
    if (lowered.includes('like')) {
      return "'%sample%'";
    }
    if (includesAny(lowered, ['amount', 'price', 'cost', 'fee'])) {
      return '99.99';
    }
    if (includesAny(lowered, ['=', '>', '<', '>=', '<='])) {
      return '44';
    }
    return "'sample_value'";
  }

  /** Extract columns from a SELECT query, keyed by table. */
  async extractColumns(query: string): Promise<Map<string, Set<string>>> {
    try {
      const { stmts } = await parseSql(query);
      const stmt = AstNode.from(stmts[0]?.stmt);
      if (!stmt?.is('SelectStmt')) {
        return new Map();
      }
      return this.extractStmtColumns(stmt);
    } catch {
      log('WARNING', 'Error extracting columns from query');
      return new Map();
    }
  }

  /** Extract columns from a parsed SelectStmt. */
  extractStmtColumns(stmt: AstNode): Map<string, Set<string>> {
    try {
      const collector = new ColumnCollector();
      collector.visit(stmt);
      return collector.columns;
    } catch {
      log('WARNING', `Error extracting columns from query: ${stmt.type}`);
      return new Map();
    }
  }
}
