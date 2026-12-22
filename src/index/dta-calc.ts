import type { CatalogTable } from '../sql/catalog-columns.ts';
import * as cell from '../sql/cells.ts';
import type { ColumnRole, TableColumns } from '../sql/column-collector.ts';
import { collectColumns, compareRoles } from '../sql/column-collector.ts';
import type { IndexDefinition } from '../sql/index-definition.ts';
import { AstNode, loadParser, parseSqlSync } from '../sql/pg-ast.ts';
import type { SqlExecutor } from '../sql/safe-sql.ts';
import { SafeSqlDriver } from '../sql/safe-sql.ts';
import type { Row } from '../sql/sql-driver.ts';
import type { IndexConfiguration, IndexCandidate, QueryWeight } from './index-opt-base.ts';
import { IndexTuningBase, indexCandidate } from './index-opt-base.ts';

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
  type: string;
  unique: boolean;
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

/** What the queries of a workload that read a column add up to. */
interface ColumnTotals {
  /** The weight of the queries that give it each role other than `used`. */
  readonly roleWeights: Map<ColumnRole, number>;
  /** The sum of `roleWeights`. */
  weight: number;
  /** The number of queries that read it. */
  queries: number;
}

/** How a workload uses a column: the role the most query weight is behind, and the weight of all its roles. */
interface ColumnUse {
  readonly role: ColumnRole;
  readonly weight: number;
}

/** A statement's columns and the weight of its query. */
interface WeightedColumns {
  readonly columns: TableColumns;
  readonly weight: number;
}

/** The heaviest role other than `used`; the stronger one wins a tie. */
function heaviestRole(roleWeights: ReadonlyMap<ColumnRole, number>): ColumnRole {
  const [heaviest] = [...roleWeights].toSorted(([a, left], [b, right]) => right - left || compareRoles(a, b));
  return heaviest?.[0] ?? 'used';
}

/** table -> column -> its totals over the workload */
function workloadColumns(statements: readonly WeightedColumns[]): Map<string, Map<string, ColumnTotals>> {
  const tables = new Map<string, Map<string, ColumnTotals>>();
  for (const { columns, weight } of statements) {
    for (const [table, roles] of columns) {
      let merged = tables.get(table);
      if (!merged) {
        merged = new Map();
        tables.set(table, merged);
      }
      for (const [column, role] of roles) {
        const totals = merged.get(column) ?? { roleWeights: new Map<ColumnRole, number>(), weight: 0, queries: 0 };
        merged.set(column, totals);
        totals.queries += 1;
        if (role !== 'used') {
          // Added in workload order, so columns read by the same queries get bit-identical sums and tie.
          totals.weight += weight;
          totals.roleWeights.set(role, (totals.roleWeights.get(role) ?? 0) + weight);
        }
      }
    }
  }
  return tables;
}

/** Sorts the stronger role first, then the heavier column. */
function compareUses(a: ColumnUse, b: ColumnUse): number {
  return compareRoles(a.role, b.role) || b.weight - a.weight;
}

/** The filter columns that tie with another on role and weight, where distinct values decide between them. */
function tiedColumns(columns: readonly (readonly [string, ColumnUse])[]): string[] {
  return columns
    .filter(
      ([, use]) =>
        (use.role === 'equality' || use.role === 'filter') &&
        columns.some(([, other]) => other !== use && compareUses(use, other) === 0)
    )
    .map(([column]) => column);
}

/**
 * The column order of a table's index candidates; each column set is generated in this one order. The columns a filter
 * compares for equality come first, because an index can lead with them, then the other filter columns (ranges, say),
 * then the rest, which an index serves only after the filter columns (ORDER BY columns). Within a role the heavier
 * column leads, then the one with more distinct values (`distinctCounts` has them for tied filter columns only, and a
 * column without a count goes last), then the first by name.
 */
function orderIndexColumns(
  columns: readonly (readonly [string, ColumnUse])[],
  distinctCounts: ReadonlyMap<string, number> = new Map()
): string[] {
  return columns
    .toSorted(
      ([a, left], [b, right]) =>
        compareUses(left, right) ||
        (distinctCounts.get(b) ?? 0) - (distinctCounts.get(a) ?? 0) ||
        (a < b ? -1 : Number(a > b))
    )
    .map(([column]) => column);
}

/** The columns `columnPairs` returns the arrays of, as the FROM item `p`. */
const FROM_COLUMN_PAIRS = `
            FROM ROWS FROM (pg_catalog.unnest({}::text[]), pg_catalog.unnest({}::text[]),
                            pg_catalog.unnest({}::text[]), pg_catalog.unnest({}::text[]))
                 AS p(table_key, schema_name, relname, column_name)`;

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
  chosen: Iterable<IndexCandidate>,
  candidates: Iterable<IndexCandidate>
): Map<string, IndexCandidate> {
  const chosenKeys = new Set([...chosen].map((idx) => idx.index.key));
  const byKey = new Map<string, IndexCandidate>();
  const ordered = [...candidates]
    .map((candidate) => [candidate.index.key, candidate] as const)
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
      return { indexes: new Set(), cost: Number.POSITIVE_INFINITY };
    }

    const currentCost = await this.evaluateConfigurationCost(queryWeights, []);
    return await this.enumerateGreedy(queryWeights, new Set(), currentCost, new Set(allCandidates));
  }

  /** Generates index candidates from queries, with batch creation. */
  async generateCandidates(workload: readonly QueryWeight[]): Promise<IndexCandidate[]> {
    // The parser must be loaded before the synchronous index comparison.
    await loadParser();

    const statements: WeightedColumns[] = [];
    for (const { stmt, weight } of workload) {
      statements.push({ columns: await collectColumns(stmt, this.catalogColumns), weight });
    }
    // Filter out columns that appear in fewer than minColumnUsage queries or that no WHERE, JOIN, HAVING or ORDER BY
    // reads, and order the rest.
    const keptColumns = new Map<string, [string, ColumnUse][]>();
    for (const [tbl, columns] of workloadColumns(statements)) {
      const kept = [...columns].flatMap(([column, { roleWeights, weight, queries }]): [string, ColumnUse][] => {
        const role = heaviestRole(roleWeights);
        return queries >= this.minColumnUsage && role !== 'used' ? [[column, { role, weight }]] : [];
      });
      if (kept.length > 0) {
        keptColumns.set(tbl, kept);
      }
    }
    const distinctCounts = await this.tiedDistinctCounts(keptColumns);

    const candidates: IndexCandidate[] = [];
    for (const [table, columns] of keptColumns) {
      const colList = orderIndexColumns(columns, distinctCounts.get(table));
      // Every combination of the columns is generated, up to maxIndexWidth wide
      const maxWidth = Math.min(this.maxIndexWidth, colList.length);
      for (let width = 1; width <= maxWidth; width += 1) {
        for (const combo of combinations(colList, width)) {
          candidates.push(indexCandidate(table, combo));
        }
      }
    }

    // filter out duplicates with the existing indexes of the candidates' tables
    const tables = await this.catalogColumns.tables(candidates.map((c) => c.index.table));
    const existing = await this.getExistingIndexes([...tables.values()]);
    const filteredCandidates = candidates.filter((c) => !this.indexExists(c.index, existing.get(c.index.table) ?? []));

    // filter out long text columns
    return await this.filterLongTextColumns(filteredCandidates);
  }

  /**
   * The arrays that fill `FROM_COLUMN_PAIRS` for the given table keys and columns. Pairs of a table the catalog does not
   * know are left out; undefined when none is left.
   */
  private async columnPairs(columns: readonly (readonly [string, string])[]): Promise<string[][] | undefined> {
    const tables = await this.catalogColumns.tables(columns.map(([key]) => key));
    const pairs = columns.flatMap(([key, column]) => {
      const table = tables.get(key);
      return table ? [{ table, column }] : [];
    });
    return pairs.length === 0
      ? undefined
      : [
          pairs.map(({ table }) => table.key),
          pairs.map(({ table }) => table.schema),
          pairs.map(({ table }) => table.relname),
          pairs.map(({ column }) => column),
        ];
  }

  /** table -> column -> distinct values, for the tied columns of `tables` that pg_stats knows. */
  private async tiedDistinctCounts(
    tables: ReadonlyMap<string, readonly (readonly [string, ColumnUse])[]>
  ): Promise<Map<string, Map<string, number>>> {
    const counts = new Map<string, Map<string, number>>();
    const tied = [...tables].flatMap(([key, columns]) => tiedColumns(columns).map((column) => [key, column] as const));
    const pairs = await this.columnPairs(tied);
    if (!pairs) {
      return counts;
    }
    // A table with children also has a row that counts theirs. Its own row comes last and is kept, because an index on
    // it holds only its own rows, which are also those reltuples counts; a partitioned table has only the other.
    const query = `
            SELECT p.table_key, p.column_name, s.n_distinct, c.reltuples${FROM_COLUMN_PAIRS}
            JOIN pg_catalog.pg_namespace n ON n.nspname = p.schema_name
            JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = p.relname
            JOIN pg_catalog.pg_stats s
              ON s.schemaname = p.schema_name AND s.tablename = p.relname AND s.attname = p.column_name
            ORDER BY s.inherited DESC
        `;
    for (const row of await SafeSqlDriver.executeParamQuery(this.sqlDriver, query, pairs)) {
      const key = cell.text(row, 'table_key');
      const nDistinct = cell.numeric(row, 'n_distinct');
      const reltuples = cell.numeric(row, 'reltuples');
      // A negative figure is a fraction of the rows. TRUNCATE sets reltuples to -1 and keeps the statistics; until the
      // next ANALYZE a fraction then goes before every count, since it mostly stands for a column with many values.
      const count = nDistinct < 0 ? -nDistinct * (reltuples > 0 ? reltuples : Number.MAX_SAFE_INTEGER) : nDistinct;
      counts.set(key, (counts.get(key) ?? new Map<string, number>()).set(cell.text(row, 'column_name'), count));
    }
    return counts;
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
    currentIndexes: Set<IndexCandidate>,
    currentCost: number,
    candidateIndexes: Set<IndexCandidate>
  ): Promise<IndexConfiguration> {
    const alpha = this.paretoAlpha;
    const { minTimeImprovement } = this;

    const candidatesByKey = distinctCandidates(currentIndexes, candidateIndexes);

    // The tables involved in this analysis
    const tables = new Set<string>();
    for (const idx of candidatesByKey.values()) {
      tables.add(idx.index.table);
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
      currentCost > 0 && currentSpace > 0
        ? Math.log(currentTime) + alpha * Math.log(currentSpace)
        : Number.POSITIVE_INFINITY;

    // No index can lower a zero cost (and the relative improvement divides by it), so the search stops there;
    // otherwise it exits through the stopping criteria inside the loop.
    while (currentTime > 0) {
      let best: { candidate: IndexCandidate; time: number; space: number; objective: number } | undefined;

      for (const candidate of candidatesByKey.values()) {
        // Additional size from this index
        const indexSize = await this.estimateIndexSize(candidate.index);
        // Total space with this index = current space + new index size
        const testSpace = currentSpace + indexSize;

        // Check budget constraint
        if (this.exceedsBudget(testSpace - baseRelationSize)) {
          continue;
        }

        // New time (cost) with this index
        const testTime = await this.evaluateConfigurationCost(
          queries,
          [...currentIndexes, candidate].map((idx) => idx.index)
        );

        // Relative time improvement
        const timeImprovement = (currentTime - testTime) / currentTime;

        // Skip an index that does not lower the cost, or lowers it less than the threshold
        if (timeImprovement <= 0 || timeImprovement < minTimeImprovement) {
          continue;
        }

        // A configuration the planner costs at zero cannot be beaten.
        const testObjective =
          testTime > 0 ? Math.log(testTime) + alpha * Math.log(testSpace) : Number.NEGATIVE_INFINITY;

        // The objective must improve on the current configuration's, not on the round's best so far.
        if (testObjective >= currentObjective) {
          continue;
        }

        // The lowest cost wins. Candidates often tie on planner cost (trailing columns that do not change the
        // plan); among those the smaller index wins, and among equal ones the first in key order.
        if (best === undefined || testTime < best.time || (testTime === best.time && testSpace < best.space)) {
          best = { candidate, time: testTime, space: testSpace, objective: testObjective };
        }
      }

      // If no improvement or no valid candidates, stop
      if (best === undefined) {
        break;
      }

      // Add the best index and update metrics
      currentIndexes.add(best.candidate);
      candidatesByKey.delete(best.candidate.index.key);

      currentTime = best.time;
      currentSpace = best.space;
      currentObjective = best.objective;

      // Check the time limit after doing at least one iteration
      if (this.checkTime()) {
        break;
      }
    }

    return { indexes: currentIndexes, cost: currentTime };
  }

  private exceedsBudget(indexBytes: number): boolean {
    return this.budgetMb > 0 && indexBytes > this.budgetMb * MEGABYTE;
  }

  private async sumIndexSizes(indexes: Iterable<IndexCandidate>): Promise<number> {
    let total = 0;
    for (const idx of indexes) {
      total += await this.estimateIndexSize(idx.index);
    }
    return total;
  }

  /**
   * Filter out indexes that contain long text columns based on catalog
   * information. `maxTextLength` is the maximum allowed text length.
   */
  async filterLongTextColumns(candidates: IndexCandidate[], maxTextLength = 100): Promise<IndexCandidate[]> {
    if (candidates.length === 0) {
      return [];
    }

    // The unique table.column combinations
    const tableColumns = new Map<string, [string, string]>();
    for (const candidate of candidates) {
      for (const column of candidate.index.columns) {
        tableColumns.set(pairKey(candidate.index.table, column), [candidate.index.table, column]);
      }
    }

    const pairs = await this.columnPairs([...tableColumns.values()]);
    // A candidate on an unresolved table passes the filter; with no table resolved, every candidate passes
    if (!pairs) {
      return candidates;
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
                   END AS potential_long_text${FROM_COLUMN_PAIRS}
            JOIN information_schema.columns col
              ON col.table_schema = p.schema_name AND col.table_name = p.relname AND col.column_name = p.column_name
            LEFT JOIN pg_catalog.pg_stats s
              ON s.schemaname = p.schema_name AND s.tablename = p.relname AND s.attname = p.column_name
        `;

    const result = (await SafeSqlDriver.executeParamQuery(this.sqlDriver, typeQuery, pairs)).map(toLongTextRow);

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
    return candidates.flatMap((candidate) => {
      const keys = candidate.index.columns.map((column) => pairKey(candidate.index.table, column));
      if (keys.some((key) => problematicColumns.has(key))) {
        return [];
      }
      return keys.some((key) => potentialProblematicColumns.has(key))
        ? [{ ...candidate, potentialProblematicReason: 'long_text_column' }]
        : [candidate];
    });
  }

  /** The index definitions of each of `tables`, by the table's key; only those tables are queried. */
  async getExistingIndexes(tables: readonly CatalogTable[]): Promise<Map<string, string[]>> {
    const definitions = new Map<string, string[]>();
    if (tables.length === 0) {
      return definitions;
    }
    const query = `
        SELECT x.indrelid::pg_catalog.int8 AS relid, pg_catalog.pg_get_indexdef(x.indexrelid) AS definition
        FROM pg_catalog.pg_index x
        WHERE x.indrelid = ANY({}::pg_catalog.oid[])
        ORDER BY 1, 2
        `;
    const rows = await SafeSqlDriver.executeParamQuery(this.sqlDriver, query, [tables.map((table) => table.oid)]);
    const keys = new Map(tables.map((table) => [table.oid, table.key]));
    for (const row of rows) {
      const key = keys.get(Number(cell.int8(row, 'relid')));
      if (key !== undefined) {
        definitions.set(key, [...(definitions.get(key) ?? []), cell.text(row, 'definition')]);
      }
    }
    return definitions;
  }

  /**
   * Check if an index with the same columns and type is among the `definitions` (`pg_get_indexdef` of each
   * index on its table), by parsing them and comparing their structure. The parser must be loaded
   * (`loadParser()`) beforehand.
   */
  indexExists(index: IndexDefinition, definitions: readonly string[]): boolean {
    const candidateInfo = this.extractIndexInfo(DatabaseTuningAdvisor.parseFirstStatement(index.definition));

    for (const existingDef of definitions) {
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
      // The parser has already folded unquoted names; folding again would match "OrderDate" with orderdate
      columns,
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
