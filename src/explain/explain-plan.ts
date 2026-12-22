import { ErrorResult, ExplainPlanArtifact, HypotheticalPlanComparison } from '../artifacts.ts';
import { errorMessage, UsageError } from '../errors.ts';
import { isJsonObject } from '../json.ts';
import { SqlBindParams } from '../sql/bind-params.ts';
import { CatalogColumns } from '../sql/catalog-columns.ts';
import * as cell from '../sql/cells.ts';
import { getPostgresVersion } from '../sql/extension-utils.ts';
import type { IndexDefinition } from '../sql/index-definition.ts';
import { parseSql } from '../sql/pg-ast.ts';
import type { SqlExecutor } from '../sql/safe-sql.ts';
import { SafeSqlDriver, queryRows } from '../sql/safe-sql.ts';
import type { Row } from '../sql/sql-driver.ts';

const BIND_VARIABLE_PATTERN = /\$\d+/u;
const LIKE_PATTERN = /\bLIKE\b/iu;

/**
 * The plan as plain JSON values. The pool parses json losslessly, so every cost and row count arrives as a raw JSON
 * value; plan readers do arithmetic and need doubles, so the plan is re-parsed with plain JSON.parse. Text a driver
 * hands over is parsed directly and kept as it is when it is not JSON.
 */
function parsePlanColumn(value: unknown): unknown {
  if (typeof value !== 'string') {
    // oxlint-disable-next-line unicorn/prefer-structured-clone -- not a clone: the round trip turns raw JSON numbers into doubles, structuredClone would copy them as they are
    return JSON.parse(JSON.stringify(value)) as unknown;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** The parsed `QUERY PLAN` of an EXPLAIN result, or undefined when it returned no row. */
function queryPlan(rows: readonly Row[]): unknown {
  const [row] = rows;
  return row ? parsePlanColumn(cell.value(row, 'QUERY PLAN')) : undefined;
}

/** EXPLAIN (GENERIC_PLAN) needs PostgreSQL 16. */
const GENERIC_PLAN_MIN_VERSION = 16;

interface ExplainOptions {
  readonly analyze?: boolean;
  readonly genericPlan?: boolean;
  readonly hypotheticalIndexes?: readonly IndexDefinition[];
}

/** The SQL to explain holds several statements. */
export class MultipleStatementsError extends UsageError {
  constructor(count: number) {
    super(`Only one statement can be explained, but the SQL has ${count}`);
    this.name = 'MultipleStatementsError';
  }
}

/**
 * EXPLAIN covers only the first statement of the text after it. Postgres would run the others, and a COMMIT among them
 * ends the READ ONLY transaction. SQL the parser cannot read is refused too, since its statements cannot be counted.
 */
async function requireOneStatement(query: string): Promise<void> {
  const { stmts } = await parseSql(query);
  if (stmts.length > 1) {
    throw new MultipleStatementsError(stmts.length);
  }
}

/** The EXPLAIN statement, preceded by one `hypopg_create_index` call per hypothetical index. */
function explainStatement(query: string, { analyze, genericPlan, hypotheticalIndexes = [] }: ExplainOptions): string {
  const options = ['FORMAT JSON'];
  if (analyze) {
    options.push('ANALYZE');
  }
  if (genericPlan) {
    options.push('GENERIC_PLAN');
  }
  if (hypotheticalIndexes.length > 0) {
    options.push('COSTS TRUE');
  }
  const indexes = [...new Map(hypotheticalIndexes.map((idx) => [idx.key, idx])).values()];
  // The driver resets the session after the call, which drops these hypothetical indexes.
  const createIndexes = SafeSqlDriver.paramSqlToQuery(
    'SELECT hypopg_create_index({});'.repeat(indexes.length),
    indexes.map((idx) => idx.definition)
  );
  return `${createIndexes}EXPLAIN (${options.join(', ')}) ${query}`;
}

/** Tool for generating and analyzing PostgreSQL explain plans. */
export class ExplainPlanTool {
  readonly sqlDriver: SqlExecutor;

  constructor(sqlDriver: SqlExecutor) {
    this.sqlDriver = sqlDriver;
  }

  /** Replace bind variables with sample values in a query when needed. */
  async replaceQueryParametersIfNeeded(sqlQuery: string): Promise<{ query: string; useGenericPlan: boolean }> {
    let useGenericPlan = false;
    let query = sqlQuery;

    // If query has bind variables, check PostgreSQL version for generic plan support
    if (ExplainPlanTool.hasBindVariables(query)) {
      const hasLike = ExplainPlanTool.hasLikeExpressions(query);

      // LIKE expressions don't work with GENERIC_PLAN
      if (hasLike || (await getPostgresVersion(this.sqlDriver)) < GENERIC_PLAN_MIN_VERSION) {
        const bindParams = new SqlBindParams(this.sqlDriver, new CatalogColumns(this.sqlDriver));
        query = await bindParams.replaceParameters(query);
      } else {
        useGenericPlan = true;
      }
    }

    return { query, useGenericPlan };
  }

  /** Generate an EXPLAIN plan for a SQL query. */
  async explain(sqlQuery: string, doAnalyze = false): Promise<ExplainPlanArtifact | ErrorResult> {
    const { query, useGenericPlan } = await this.replaceQueryParametersIfNeeded(sqlQuery);
    return await this.runExplainQuery(query, { analyze: doAnalyze, genericPlan: useGenericPlan });
  }

  /** Generate an EXPLAIN ANALYZE plan for a SQL query. */
  explainAnalyze(sqlQuery: string): Promise<ExplainPlanArtifact | ErrorResult> {
    return this.explain(sqlQuery, true);
  }

  /** Generate an explain plan for a query as if certain indexes existed; client input goes through checkHypotheticalIndexes first. */
  async explainWithHypotheticalIndexes(
    sqlQuery: string,
    hypotheticalIndexes: readonly IndexDefinition[]
  ): Promise<HypotheticalPlanComparison | ErrorResult> {
    // Replaced once: sampled parameter values can differ between runs, and both plans must see the same query.
    const { query, useGenericPlan } = await this.replaceQueryParametersIfNeeded(sqlQuery);

    const current = await this.runExplainQuery(query, { genericPlan: useGenericPlan });
    if (current instanceof ErrorResult) {
      return new ErrorResult(`Current plan: ${current.value}`, { cause: current.cause });
    }
    const hypothetical = await this.runExplainQuery(query, { genericPlan: useGenericPlan, hypotheticalIndexes });
    if (hypothetical instanceof ErrorResult) {
      return new ErrorResult(`Plan with hypothetical indexes: ${hypothetical.value}`, { cause: hypothetical.cause });
    }
    return new HypotheticalPlanComparison(current, hypothetical);
  }

  /** Check if a query contains bind variables ($1, $2, etc). */
  static hasBindVariables(query: string): boolean {
    return BIND_VARIABLE_PATTERN.test(query);
  }

  /** Check if a query contains LIKE expressions, which don't work with GENERIC_PLAN. */
  static hasLikeExpressions(query: string): boolean {
    return LIKE_PATTERN.test(query);
  }

  private async runExplainQuery(query: string, options: ExplainOptions): Promise<ExplainPlanArtifact | ErrorResult> {
    try {
      const queryPlanData = await this.explainJson(query, options);
      if (queryPlanData === undefined) {
        return new ErrorResult('No results returned from EXPLAIN');
      }
      if (!Array.isArray(queryPlanData)) {
        return new ErrorResult('Expected a JSON array from EXPLAIN');
      }
      if (queryPlanData.length === 0) {
        return new ErrorResult('No results returned from EXPLAIN');
      }

      const planDict: unknown = queryPlanData[0];
      if (!isJsonObject(planDict)) {
        return new ErrorResult('Expected a JSON object in the EXPLAIN result');
      }

      try {
        return ExplainPlanArtifact.fromJsonData(planDict);
      } catch (error) {
        return new ErrorResult(`Internal error converting explain plan - do not retry: ${errorMessage(error)}`);
      }
    } catch (error) {
      return new ErrorResult(`Error executing explain plan: ${errorMessage(error)}`, { cause: error });
    }
  }

  /** Generate an explain plan for a query with the specified indexes enabled; undefined when EXPLAIN returned none. */
  async generateExplainPlanWithHypotheticalIndexes(
    queryText: string,
    indexes: readonly IndexDefinition[]
  ): Promise<unknown> {
    const planData = await this.explainJson(queryText, { hypotheticalIndexes: indexes });
    return Array.isArray(planData) ? (planData[0] as unknown) : undefined;
  }

  /** The parsed `QUERY PLAN` of the EXPLAIN, or undefined when it returned no row. */
  private async explainJson(query: string, options: ExplainOptions): Promise<unknown> {
    await requireOneStatement(query);
    return queryPlan(await queryRows(this.sqlDriver, explainStatement(query, options)));
  }
}
