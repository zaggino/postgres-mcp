import { ErrorResult, ExplainPlanArtifact, HypotheticalPlanComparison } from '../artifacts.ts';
import { errorMessage } from '../errors.ts';
import { isJsonObject } from '../json.ts';
import { logLine } from '../log.ts';
import { SqlBindParams } from '../sql/bind-params.ts';
import { CatalogColumns } from '../sql/catalog-columns.ts';
import * as cell from '../sql/cells.ts';
import { getPostgresVersion } from '../sql/extension-utils.ts';
import type { IndexDefinition } from '../sql/index-definition.ts';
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

      const meetsPgVersionRequirement = (await getPostgresVersion(this.sqlDriver)) >= 16;

      // PostgreSQL < 16, or LIKE expressions (which don't work with GENERIC_PLAN)
      if (!meetsPgVersionRequirement || hasLike) {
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
    const { query: modifiedSqlQuery, useGenericPlan } = await this.replaceQueryParametersIfNeeded(sqlQuery);
    return await this.runExplainQuery(modifiedSqlQuery, doAnalyze, useGenericPlan);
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
    try {
      const indexes = new Map(hypotheticalIndexes.map((definition) => [definition.key, definition]));

      // Replaced once: both plans must see the same query text.
      const { query: modifiedSqlQuery, useGenericPlan } = await this.replaceQueryParametersIfNeeded(sqlQuery);

      const current = await this.runExplainQuery(modifiedSqlQuery, false, useGenericPlan);
      if (current instanceof ErrorResult) {
        return current;
      }

      const planData = await this.generateExplainPlanWithHypotheticalIndexes(
        modifiedSqlQuery,
        [...indexes.values()],
        useGenericPlan
      );

      // Check if we got a valid plan
      if (!(isJsonObject(planData) && 'Plan' in planData)) {
        return new ErrorResult('Failed to generate a valid explain plan with the hypothetical indexes');
      }

      try {
        return new HypotheticalPlanComparison(current, ExplainPlanArtifact.fromJsonData(planData));
      } catch (error) {
        return new ErrorResult(`Error converting explain plan: ${errorMessage(error)}`);
      }
    } catch (error) {
      logLine(`Error in explain_with_hypothetical_indexes: ${errorMessage(error)}`);
      return new ErrorResult(`Error generating explain plan with hypothetical indexes: ${errorMessage(error)}`, {
        cause: error,
      });
    }
  }

  /** Check if a query contains bind variables ($1, $2, etc). */
  static hasBindVariables(query: string): boolean {
    return BIND_VARIABLE_PATTERN.test(query);
  }

  /** Check if a query contains LIKE expressions, which don't work with GENERIC_PLAN. */
  static hasLikeExpressions(query: string): boolean {
    return LIKE_PATTERN.test(query);
  }

  private async runExplainQuery(
    query: string,
    analyze: boolean,
    genericPlan: boolean
  ): Promise<ExplainPlanArtifact | ErrorResult> {
    try {
      const explainOptions = ['FORMAT JSON'];
      if (analyze) {
        explainOptions.push('ANALYZE');
      }
      if (genericPlan) {
        explainOptions.push('GENERIC_PLAN');
      }

      const explainQ = `EXPLAIN (${explainOptions.join(', ')}) ${query}`;
      const rows = await queryRows(this.sqlDriver, explainQ);
      const queryPlanData = queryPlan(rows);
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
    indexes: readonly IndexDefinition[],
    useGenericPlan = false
  ): Promise<unknown> {
    try {
      const hypothetical = indexes.length > 0;
      const createIndexesQuery = SafeSqlDriver.paramSqlToQuery(
        'SELECT hypopg_create_index({});'.repeat(indexes.length),
        indexes.map((idx) => idx.definition)
      );

      // Execute explain with the indexes
      const explainOptions = ['FORMAT JSON'];
      if (useGenericPlan) {
        explainOptions.push('GENERIC_PLAN');
      }
      if (hypothetical) {
        explainOptions.push('COSTS TRUE');
      }

      const explainPlanQuery = `${createIndexesQuery}EXPLAIN (${explainOptions.join(', ')}) ${queryText}`;
      // The driver resets the session after the call, which drops these hypothetical indexes.
      const planResult = await queryRows(this.sqlDriver, explainPlanQuery);

      const planData = queryPlan(planResult);
      return Array.isArray(planData) ? (planData[0] as unknown) : undefined;
    } catch (error) {
      logLine(`Error getting explain plan: ${errorMessage(error)}`);
      throw error;
    }
  }
}
