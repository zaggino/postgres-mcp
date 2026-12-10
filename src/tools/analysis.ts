import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import type { ErrorResult } from '../artifacts.ts';
import { ExplainPlanArtifact } from '../artifacts.ts';
import { DatabaseHealthTool } from '../database-health/database-health.ts';
import { errorMessage } from '../errors.ts';
import { ExplainPlanTool } from '../explain/explain-plan.ts';
import type { HypotheticalIndex } from '../explain/hypothetical-index.ts';
import { checkHypotheticalIndexes } from '../explain/hypothetical-index.ts';
import type { AdvisorResult } from '../index/advisor-result.ts';
import { DatabaseTuningAdvisor } from '../index/dta-calc.ts';
import { TextPresentation } from '../index/presentation.ts';
import { toJson } from '../json.ts';
import { decodeArrayColumns } from '../sql/array-types.ts';
import { requireHypopg } from '../sql/extension-utils.ts';
import type { SqlExecutor } from '../sql/safe-sql.ts';
import { TopQueriesCalc } from '../top-queries/top-queries-calc.ts';
import { formatError, formatTextResponse } from './result.ts';

export const TOP_QUERIES_SORTS = ['resources', 'total_time', 'mean_time'] as const;
export type TopQueriesSort = (typeof TOP_QUERIES_SORTS)[number];

export async function explainQuery(
  sqlDriver: SqlExecutor,
  sql: string,
  analyze: boolean,
  hypotheticalIndexes: readonly HypotheticalIndex[]
): Promise<CallToolResult> {
  const explainTool = new ExplainPlanTool(sqlDriver);
  let result: ExplainPlanArtifact | ErrorResult;

  // If hypothetical indexes are specified, check for HypoPG extension
  if (hypotheticalIndexes.length > 0) {
    if (analyze) {
      return formatError('Cannot use analyze and hypothetical indexes together');
    }
    const checked = await checkHypotheticalIndexes(hypotheticalIndexes);
    await requireHypopg(sqlDriver);
    result = await explainTool.explainWithHypotheticalIndexes(sql, checked);
  } else if (analyze) {
    result = await explainTool.explainAnalyze(sql);
  } else {
    result = await explainTool.explain(sql);
  }

  if (result instanceof ExplainPlanArtifact) {
    return formatTextResponse(result.toText());
  }
  return formatError(result);
}

/**
 * One JSON key per column, in column order. The first column with a name keeps it; a later duplicate becomes
 * `<name>_N` with the lowest N >= 2 that is neither a column name of the result nor a key already assigned.
 */
function uniqueColumnKeys(names: readonly string[]): string[] {
  const taken = new Set(names);
  const seen = new Set<string>();
  return names.map((name) => {
    let key = name;
    if (seen.has(key)) {
      let n = 2;
      while (taken.has(`${name}_${n}`)) {
        n += 1;
      }
      key = `${name}_${n}`;
      taken.add(key);
    }
    seen.add(name);
    return key;
  });
}

/** A failure of the array decoding; the statement was rolled back. */
class ResultProcessingError extends Error {
  constructor(cause: unknown) {
    super(`The statement was rolled back because processing its result failed: ${errorMessage(cause)}`, { cause });
    this.name = 'ResultProcessingError';
  }
}

export async function executeSql(sqlDriver: SqlExecutor, sql: string): Promise<CallToolResult> {
  const { columns, rows } = await sqlDriver.transaction(async (tx) => {
    const table = await tx.executeTable(sql);
    try {
      return await decodeArrayColumns(table, tx);
    } catch (error) {
      throw new ResultProcessingError(error);
    }
  });
  if (columns.length === 0) {
    return formatTextResponse('No results');
  }
  const keys = uniqueColumnKeys(columns.map((column) => column.name));
  const objects = rows.map((row) => Object.fromEntries(keys.map((key, index) => [key, row[index]])));
  return formatTextResponse(toJson(objects));
}

/** The structured result, and the same result as JSON text. */
function advisorResponse(result: AdvisorResult): CallToolResult {
  return { content: [{ type: 'text', text: toJson(result) }], structuredContent: result };
}

export async function analyzeWorkloadIndexes(sqlDriver: SqlExecutor, maxIndexSizeMb: number): Promise<CallToolResult> {
  const indexTuning = new DatabaseTuningAdvisor(sqlDriver);
  const dtaTool = new TextPresentation(indexTuning);
  const result = await dtaTool.analyzeWorkload(maxIndexSizeMb);
  return advisorResponse(result);
}

export async function analyzeQueryIndexes(
  sqlDriver: SqlExecutor,
  queries: string[],
  maxIndexSizeMb: number
): Promise<CallToolResult> {
  const indexTuning = new DatabaseTuningAdvisor(sqlDriver);
  const dtaTool = new TextPresentation(indexTuning);
  const result = await dtaTool.analyzeQueries(queries, maxIndexSizeMb);
  return advisorResponse(result);
}

export async function analyzeDbHealth(sqlDriver: SqlExecutor, healthType: string): Promise<CallToolResult> {
  const healthTool = new DatabaseHealthTool(sqlDriver);
  return formatTextResponse(await healthTool.health(healthType));
}

export async function getTopQueries(
  sqlDriver: SqlExecutor,
  sortBy: TopQueriesSort,
  limit: number
): Promise<CallToolResult> {
  const topQueriesTool = new TopQueriesCalc(sqlDriver);

  switch (sortBy) {
    case 'resources': {
      return formatTextResponse(await topQueriesTool.getTopResourceQueries());
    }
    case 'total_time': {
      return formatTextResponse(await topQueriesTool.getTopQueriesByTime(limit, 'total'));
    }
    case 'mean_time': {
      return formatTextResponse(await topQueriesTool.getTopQueriesByTime(limit, 'mean'));
    }
    default: {
      const unreachable: never = sortBy;
      throw new Error(`Unknown sort_by: ${String(unreachable)}`);
    }
  }
}
