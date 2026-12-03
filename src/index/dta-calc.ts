import type { CatalogTable } from '../sql/catalog-columns.ts';
import { mergeColumns } from '../sql/catalog-columns.ts';
import * as cell from '../sql/cells.ts';
import type { ColumnUsage } from '../sql/column-collector.ts';
import { collectColumns } from '../sql/column-collector.ts';
import { AstNode, loadParser, parseSqlSync } from '../sql/pg-ast.ts';
import type { SqlExecutor } from '../sql/safe-sql.ts';
import { SafeSqlDriver } from '../sql/safe-sql.ts';
import type { Row } from '../sql/sql-driver.ts';
import type { IndexConfiguration, QueryWeight } from './index-opt-base.ts';
import { IndexRecommendation, IndexTuningBase } from './index-opt-base.ts';

const MEGABYTE = 1024 * 1024;

export interface DatabaseTuningAdvisorOptions {
  /** Storage budget in MB; no limit by default. */
  budgetMb?: number;
  /** Maximum columns in an index. */
  maxIndexWidth?: number;
  /** Time limit for the entire analysis (anytime approach). */
  maxRuntimeSeconds?: number;
  /** Skip columns that appear in fewer than this many queries. */
  minColumnUsage?: number;
  /** Stop when the relative time improvement falls below this threshold. */
  minTimeImprovement?: number;
  /** Weight of the space term of the objective function. */
  paretoAlpha?: number;
}

export interface IndexInfo {
  columns: string[];
  table: string;
  type: string;
  unique: boolean;
}

/** Python's `math.log`, which rejects non-positive values. */
function pyLog(value: number): number {
  if (value <= 0) {
    throw new RangeError('math domain error');
  }
  return Math.log(value);
}

/** Python's `/`, which rejects a zero divisor. */
function pyDivide(dividend: number, divisor: number): number {
  if (divisor === 0) {
    throw new RangeError('float division by zero');
  }
  return dividend / divisor;
}

/** Python's `itertools.combinations`. */
function* combinations<T>(items: readonly T[], size: number): Generator<T[]> {
  if (size > items.length) {
    return;
  }
  if (size === 0) {
    yield [];
    return;
  }
  for (let i = 0; i <= items.length - size; i += 1) {
    const head = items[i];
    if (head === undefined) {
      continue;
    }
    for (const tail of combinations(items.slice(i + 1), size - 1)) {
      yield [head, ...tail];
    }
  }
}

/** table -> {column -> number of queries using it} */
function countColumnUsage(usages: readonly ColumnUsage[]): Map<string, Map<string, number>> {
  const tableColumnsUsage = new Map<string, Map<string, number>>();
  for (const { used } of usages) {
    for (const [tbl, cols] of used) {
      let usage = tableColumnsUsage.get(tbl);
      if (!usage) {
        usage = new Map();
        tableColumnsUsage.set(tbl, usage);
      }
      for (const c of cols) {
        usage.set(c, (usage.get(c) ?? 0) + 1);
      }
    }
  }
  return tableColumnsUsage;
}

/**
 * The column order of a table's index candidates; each column set is generated in this one order. The columns a filter
 * compares for equality come first, because an index can lead with them, then the other filter columns (ranges, say),
 * then the rest, which an index serves only after the filter columns (ORDER BY columns; columns used nowhere in a
 * condition are dropped with their candidates later). Names order each group.
 */
function orderIndexColumns(
  columns: readonly string[],
  equalities: ReadonlySet<string>,
  filters: ReadonlySet<string>
): string[] {
  const rank = (column: string): number => {
    if (equalities.has(column)) {
      return 0;
    }
    return filters.has(column) ? 1 : 2;
  };
  return columns.toSorted((a, b) => rank(a) - rank(b) || (a < b ? -1 : Number(a > b)));
}

/** A column of a candidate table; avgWidth is null when pg_stats has no statistics for it. */
interface LongTextRow {
  tableName: string;
  columnName: string;
  avgWidth: number | null;
  potentialLongText: boolean;
}

function toLongTextRow(row: Row): LongTextRow {
  return {
    tableName: cell.text(row, 'table_name'),
    columnName: cell.text(row, 'column_name'),
    avgWidth: cell.nullableInteger(row, 'avg_width'),
    potentialLongText: cell.boolean(row, 'potential_long_text'),
  };
}

/**
 * Classifies a catalog row of a column. avg_width from pg_stats is a
 * heuristic: a high value means the column likely contains long text.
 */
function classifyLongText(row: LongTextRow, maxTextLength: number): 'problematic' | 'potential' | undefined {
  if (!row.potentialLongText) {
    return undefined;
  }
  return row.avgWidth === null || row.avgWidth > maxTextLength * 0.4 ? 'problematic' : 'potential';
}

function pairKey(table: string, column: string): string {
  return JSON.stringify([table, column]);
}

/**
 * The greedy search's candidates by definition key: equal definitions are one candidate, a definition already
 * chosen is none, and the map is in key order, so the search does not depend on the order of the workload's queries.
 */
function distinctCandidates(
  chosen: Iterable<IndexRecommendation>,
  candidates: Iterable<IndexRecommendation>
): Map<string, IndexRecommendation> {
  const chosenKeys = new Set([...chosen].map((idx) => idx.indexDefinition.key));
  const byKey = new Map<string, IndexRecommendation>();
  const ordered = [...candidates]
    .map((candidate) => [candidate.indexDefinition.key, candidate] as const)
    .toSorted(([a], [b]) => (a < b ? -1 : Number(a > b)));
  for (const [key, candidate] of ordered) {
    if (!chosenKeys.has(key) && !byKey.has(key)) {
      byKey.set(key, candidate);
    }
  }
  return byKey;
}

export class DatabaseTuningAdvisor extends IndexTuningBase {
  maxRuntimeSeconds: number;
  maxIndexWidth: number;
  minColumnUsage: number;
  paretoAlpha: number;
  minTimeImprovement: number;

  constructor(sqlDriver: SqlExecutor, options: DatabaseTuningAdvisorOptions = {}) {
    super(sqlDriver);
    this.budgetMb = options.budgetMb ?? -1;
    this.maxRuntimeSeconds = options.maxRuntimeSeconds ?? 30;
    this.maxIndexWidth = options.maxIndexWidth ?? 3;
    this.minColumnUsage = options.minColumnUsage ?? 1;
    this.paretoAlpha = options.paretoAlpha ?? 2;
    this.minTimeImprovement = options.minTimeImprovement ?? 0.1;
  }

  /** Return true if we have exceeded maxRuntimeSeconds. */
  checkTime(): boolean {
    if (this.maxRuntimeSeconds <= 0) {
      return false;
    }
    const elapsedSeconds = (performance.now() - this.analysisStartTime) / 1000;
    return elapsedSeconds > this.maxRuntimeSeconds;
  }

  /** Generate index recommendations with a greedy search from no indexes, under a time cutoff. */
  protected override async generateRecommendations(queryWeights: readonly QueryWeight[]): Promise<IndexConfiguration> {
    const allCandidates = await this.generateCandidates(queryWeights);

    if (this.checkTime()) {
      return [new Set(), Number.POSITIVE_INFINITY];
    }

    const currentCost = await this.evaluateConfigurationCost(queryWeights, []);
    // The candidates themselves, so the search keeps everything the candidate step set on them
    return await this.enumerateGreedy(queryWeights, new Set(), currentCost, new Set(allCandidates));
  }

  /** Generates index candidates from queries, with batch creation. */
  async generateCandidates(workload: readonly QueryWeight[]): Promise<IndexRecommendation[]> {
    // The parser must be loaded before the synchronous index comparison.
    await loadParser();

    const usages: ColumnUsage[] = [];
    for (const [, stmt] of workload) {
      usages.push(await collectColumns(stmt, this.catalogColumns));
    }
    const tableColumnsUsage = countColumnUsage(usages);
    const filterColumns = mergeColumns(usages.map((usage) => usage.filters));
    const equalityColumns = mergeColumns(usages.map((usage) => usage.equalities));

    // Filter out columns that appear in fewer than minColumnUsage queries, and order the rest. A column is an equality
    // or a filter when any query of the workload uses it as one.
    const tableColumns = new Map<string, string[]>();
    for (const [tbl, usageMap] of tableColumnsUsage) {
      const keptCols = orderIndexColumns(
        [...usageMap].filter(([, usage]) => usage >= this.minColumnUsage).map(([column]) => column),
        equalityColumns.get(tbl) ?? new Set(),
        filterColumns.get(tbl) ?? new Set()
      );
      if (keptCols.length > 0) {
        tableColumns.set(tbl, keptCols);
      }
    }

    const candidates: IndexRecommendation[] = [];
    for (const [table, colList] of tableColumns) {
      // Every combination of the columns is generated, up to maxIndexWidth wide
      const maxWidth = Math.min(this.maxIndexWidth, colList.length);
      for (let width = 1; width <= maxWidth; width += 1) {
        for (const combo of combinations(colList, width)) {
          candidates.push(new IndexRecommendation(table, combo));
        }
      }
    }

    // filter out duplicates with the existing indexes of the candidates' tables
    const existing = await this.getExistingIndexes(await this.resolveTables(candidates.map((c) => c.table)));
    const filteredCandidates = candidates.filter((c) => !this.indexExists(c, existing.get(c.table) ?? []));

    // filter out candidates with columns not used in query conditions
    const usedColumnCandidates = this.filterCandidatesByQueryConditions(usages, filteredCandidates);

    // filter out long text columns
    return await this.filterLongTextColumns(usedColumnCandidates);
  }

  /**
   * Pareto optimal greedy approach using cost/benefit analysis:
   * - Cost: size of the base relations plus the size of the indexes (in bytes)
   * - Benefit: inverse of query execution time (1/time)
   * - Objective function: log(time) + alpha * log(space), to be minimized,
   *   with alpha=2 for 2x emphasis on space
   * - Primary stopping criterion: minimum relative time improvement threshold
   */
  async enumerateGreedy(
    queries: readonly QueryWeight[],
    currentIndexes: Set<IndexRecommendation>,
    currentCost: number,
    candidateIndexes: Set<IndexRecommendation>
  ): Promise<IndexConfiguration> {
    const alpha = this.paretoAlpha;
    const { minTimeImprovement } = this;

    const candidatesByKey = distinctCandidates(currentIndexes, candidateIndexes);

    // The tables involved in this analysis
    const tables = new Set<string>();
    for (const idx of candidatesByKey.values()) {
      tables.add(idx.table);
    }

    // Estimate base relation size for each table
    let baseRelationSize = 0;
    for (const table of tables) {
      baseRelationSize += await this.getTableSize(table);
    }

    // Calculate current indexes size
    const indexesSize = await this.sumIndexSizes(currentIndexes);

    // Total space is base relation plus indexes
    let currentSpace = baseRelationSize + indexesSize;
    let currentTime = currentCost;
    let currentObjective =
      currentCost > 0 && currentSpace > 0 ? pyLog(currentTime) + alpha * pyLog(currentSpace) : Number.POSITIVE_INFINITY;

    // No index can lower a zero cost (and the relative improvement divides by it), so the search stops there;
    // otherwise it exits through the stopping criteria inside the loop.
    while (currentTime > 0) {
      let best: { index: IndexRecommendation; time: number; space: number; objective: number } | undefined;

      for (const candidate of candidatesByKey.values()) {
        // Additional size from this index
        const indexSize = await this.estimateIndexSize(candidate.table, candidate.columns);
        // Total space with this index = current space + new index size
        const testSpace = currentSpace + indexSize;

        // Check budget constraint
        if (this.exceedsBudget(testSpace - baseRelationSize)) {
          continue;
        }

        // New time (cost) with this index
        const testTime = await this.evaluateConfigurationCost(
          queries,
          [...currentIndexes, candidate].map((idx) => idx.indexDefinition)
        );

        // Relative time improvement
        const timeImprovement = pyDivide(currentTime - testTime, currentTime);

        // Skip an index that does not lower the cost, or lowers it less than the threshold
        if (timeImprovement <= 0 || timeImprovement < minTimeImprovement) {
          continue;
        }

        // A configuration the planner costs at zero cannot be beaten.
        const testObjective = testTime > 0 ? pyLog(testTime) + alpha * pyLog(testSpace) : Number.NEGATIVE_INFINITY;

        // The objective must improve on the current configuration's, not on the round's best so far.
        if (testObjective >= currentObjective) {
          continue;
        }

        // The lowest cost wins. Candidates often tie on planner cost (trailing columns that do not change the
        // plan); among those the smaller index wins, and among equal ones the first in key order.
        if (best === undefined || testTime < best.time || (testTime === best.time && testSpace < best.space)) {
          best = { index: candidate, time: testTime, space: testSpace, objective: testObjective };
        }
      }

      // If no improvement or no valid candidates, stop
      if (best === undefined) {
        break;
      }

      // Add the best index and update metrics
      currentIndexes.add(best.index);
      candidatesByKey.delete(best.index.indexDefinition.key);

      currentTime = best.time;
      currentSpace = best.space;
      currentObjective = best.objective;

      // Check the time limit after doing at least one iteration
      if (this.checkTime()) {
        break;
      }
    }

    return [currentIndexes, currentTime];
  }

  private exceedsBudget(indexBytes: number): boolean {
    return this.budgetMb > 0 && indexBytes > this.budgetMb * MEGABYTE;
  }

  private async sumIndexSizes(indexes: Iterable<IndexRecommendation>): Promise<number> {
    let total = 0;
    for (const idx of indexes) {
      total += await this.estimateIndexSize(idx.table, idx.columns);
    }
    return total;
  }

  /** Filter out index candidates that contain columns not used in the conditions of the workload's queries. */
  filterCandidatesByQueryConditions(
    usages: readonly ColumnUsage[],
    candidates: IndexRecommendation[]
  ): IndexRecommendation[] {
    if (usages.length === 0 || candidates.length === 0) {
      return candidates;
    }

    // Columns used in conditions across all queries, by table
    const conditionColumns = mergeColumns(usages.map((usage) => usage.conditions));

    // Keep only candidates where all columns are used in conditions
    return candidates.filter((candidate) => {
      const used = conditionColumns.get(candidate.table);
      return used !== undefined && candidate.columns.every((col) => used.has(col));
    });
  }

  /**
   * Filter out indexes that contain long text columns based on catalog
   * information. `maxTextLength` is the maximum allowed text length.
   */
  async filterLongTextColumns(candidates: IndexRecommendation[], maxTextLength = 100): Promise<IndexRecommendation[]> {
    if (candidates.length === 0) {
      return [];
    }

    // The unique table.column combinations
    const tableColumns = new Map<string, [string, string]>();
    for (const candidate of candidates) {
      for (const column of candidate.columns) {
        tableColumns.set(pairKey(candidate.table, column), [candidate.table, column]);
      }
    }

    // Pairs of a table the catalog does not know are left out of the query
    const tables = await this.resolveTables(candidates.map((c) => c.table));
    const byKey = new Map(tables.map((table) => [table.key, table]));
    const pairs = [...tableColumns.values()].flatMap(([key, column]) => {
      const table = byKey.get(key);
      return table ? [{ table, column }] : [];
    });
    if (pairs.length === 0) {
      return [];
    }

    // Column types and their length limits from the catalog, matched on the schema and table name the catalog
    // resolved; p.table_key echoes the key.
    const typeQuery = `
            SELECT p.table_key AS table_name,
                   p.column_name,
                   col.data_type,
                   col.character_maximum_length,
                   s.avg_width,
                   CASE
                       WHEN col.data_type = 'text' THEN true
                       WHEN (col.data_type = 'character varying' OR col.data_type = 'varchar' OR
                            col.data_type = 'character' OR col.data_type = 'char') AND
                            (col.character_maximum_length IS NULL OR col.character_maximum_length > ${maxTextLength})
                       THEN true
                       ELSE false
                   END AS potential_long_text
            FROM ROWS FROM (pg_catalog.unnest({}::text[]), pg_catalog.unnest({}::text[]),
                            pg_catalog.unnest({}::text[]), pg_catalog.unnest({}::text[]))
                 AS p(table_key, schema_name, relname, column_name)
            JOIN information_schema.columns col
              ON col.table_schema = p.schema_name AND col.table_name = p.relname AND col.column_name = p.column_name
            LEFT JOIN pg_catalog.pg_stats s
              ON s.schemaname = p.schema_name AND s.tablename = p.relname AND s.attname = p.column_name
        `;

    const result = (
      await SafeSqlDriver.executeParamQuery(this.sqlDriver, typeQuery, [
        pairs.map(({ table }) => table.key),
        pairs.map(({ table }) => table.schema),
        pairs.map(({ table }) => table.relname),
        pairs.map(({ column }) => column),
      ])
    ).map(toLongTextRow);

    if (result.length === 0) {
      return [];
    }

    // Identify problematic columns
    const problematicColumns = new Set<string>();
    const potentialProblematicColumns = new Set<string>();

    for (const row of result) {
      const key = pairKey(row.tableName, row.columnName);
      const kind = classifyLongText(row, maxTextLength);
      if (kind === 'problematic') {
        problematicColumns.add(key);
      } else if (kind === 'potential') {
        potentialProblematicColumns.add(key);
      }
    }

    // Filter candidates based on column information
    return candidates.filter((candidate) => {
      const keys = candidate.columns.map((column) => pairKey(candidate.table, column));
      const firstProblem = keys.findIndex((key) => problematicColumns.has(key));
      // Columns before a problematic one still mark the candidate as potentially problematic
      const examined = firstProblem === -1 ? keys : keys.slice(0, firstProblem);
      if (examined.some((key) => potentialProblematicColumns.has(key))) {
        candidate.potentialProblematicReason = 'long_text_column';
      }
      return firstProblem === -1;
    });
  }

  /** The distinct tables of `keys` the catalog resolves, in first-seen order. */
  private async resolveTables(keys: Iterable<string>): Promise<CatalogTable[]> {
    const tables: CatalogTable[] = [];
    for (const key of new Set(keys)) {
      const table = await this.catalogColumns.table(key);
      if (table) {
        tables.push(table);
      }
    }
    return tables;
  }

  /** The index definitions of each of `tables`, by the table's key; only those tables are queried. */
  async getExistingIndexes(tables: readonly CatalogTable[]): Promise<Map<string, string[]>> {
    const definitions = new Map<string, string[]>();
    if (tables.length === 0) {
      return definitions;
    }
    const query = `
        SELECT p.table_key, pg_catalog.pg_get_indexdef(x.indexrelid) AS definition
        FROM ROWS FROM (pg_catalog.unnest({}::text[]), pg_catalog.unnest({}::text[]), pg_catalog.unnest({}::text[]))
             AS p(table_key, schema_name, relname)
        JOIN pg_catalog.pg_namespace n ON n.nspname = p.schema_name
        JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = p.relname
        JOIN pg_catalog.pg_index x ON x.indrelid = c.oid
        ORDER BY p.table_key, definition
        `;
    const rows = await SafeSqlDriver.executeParamQuery(this.sqlDriver, query, [
      tables.map((table) => table.key),
      tables.map((table) => table.schema),
      tables.map((table) => table.relname),
    ]);
    for (const row of rows) {
      const key = cell.text(row, 'table_key');
      definitions.set(key, [...(definitions.get(key) ?? []), cell.text(row, 'definition')]);
    }
    return definitions;
  }

  /**
   * Check if an index with the same table, columns, and type is among the
   * `definitions` of the candidate's table, by parsing them and comparing their
   * structure. The parser must be loaded (`loadParser()`) beforehand.
   */
  indexExists(index: IndexRecommendation, definitions: readonly string[]): boolean {
    const candidateInfo = this.extractIndexInfo(DatabaseTuningAdvisor.parseFirstStatement(index.definition));

    for (const existingDef of definitions) {
      // Skip if it's obviously not an index
      const upper = existingDef.toUpperCase();
      if (!(upper.includes('CREATE INDEX') || upper.includes('CREATE UNIQUE INDEX'))) {
        continue;
      }

      const existingInfo = this.extractIndexInfo(DatabaseTuningAdvisor.parseFirstStatement(existingDef));

      if (this.isSameIndex(candidateInfo, existingInfo)) {
        return true;
      }
    }

    return false;
  }

  private static parseFirstStatement(sql: string): AstNode | undefined {
    const [first] = parseSqlSync(sql).stmts;
    if (!first) {
      throw new Error('No statement found');
    }
    return AstNode.from(first.stmt);
  }

  /** Extract key information from a parsed index node. */
  extractIndexInfo(node: AstNode | undefined): IndexInfo {
    if (!node?.is('IndexStmt')) {
      throw new TypeError(`Not an index statement: ${node?.type}`);
    }

    const tableName = node.node('relation')?.string('relname');
    if (tableName === undefined) {
      throw new TypeError('Index statement has no table name');
    }

    const columns: string[] = [];
    for (const idxElem of node.nodes('indexParams')) {
      const name = idxElem.string('name');
      const expr = idxElem.node('expr');
      if (name) {
        columns.push(name);
      } else if (expr) {
        // The expression becomes a string such as "lower(name)"
        columns.push(this.astExprToString(expr));
      }
    }

    return {
      table: tableName.toLowerCase(),
      columns: columns.map((col) => col.toLowerCase()),
      // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- an empty access method falls back to btree, as upstream's `or` does
      type: (node.string('accessMethod') || 'btree').toLowerCase(),
      unique: node.fields.unique === true,
    };
  }

  /** Convert an AST expression (like FuncCall) to a string, e.g. "lower(name)". */
  astExprToString(expr: AstNode): string {
    if (expr.is('FuncCall')) {
      const names = expr.strings('funcname');
      const funcName = names.length > 0 ? names.join('.') : 'unknown_func';
      const args = expr.nodes('args').map((arg) => this.astExprToString(arg));
      return `${funcName}(${args.join(',')})`;
    }
    if (expr.is('ColumnRef')) {
      const fields = expr.strings('fields');
      return fields.length > 0 ? fields.join('.') : 'unknown_column';
    }
    if (expr.is('A_Const')) {
      const sval = expr.node('sval')?.string('sval');
      if (sval !== undefined) {
        return sval;
      }
      const ival = expr.node('ival');
      if (ival) {
        // libpg-query omits ival.ival when the integer is 0
        return String(ival.number('ival') ?? 0);
      }
      const fval = expr.node('fval')?.string('fval');
      if (fval !== undefined) {
        return fval;
      }
    }
    // Other expressions never equal a plain column name
    return `<${expr.type}>`;
  }

  /** Check if two indexes are functionally equivalent. */
  isSameIndex(index1: IndexInfo, index2: IndexInfo): boolean {
    if (index1.table !== index2.table) {
      return false;
    }

    if (index1.type !== index2.type) {
      return false;
    }

    // Same columns (order matters for most index types)?
    const sameColumns =
      index1.columns.length === index2.columns.length && index1.columns.every((col, i) => col === index2.columns[i]);
    if (!sameColumns) {
      // For hash indexes, order doesn't matter
      return (
        index1.type === 'hash' &&
        new Set(index1.columns).size === new Set(index2.columns).size &&
        index1.columns.every((col) => index2.columns.includes(col))
      );
    }

    // If one is unique and the other is not, they're different
    return !(index1.unique && !index2.unique);
  }
}
