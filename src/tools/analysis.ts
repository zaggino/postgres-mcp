import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import type { ErrorResult } from '../artifacts.ts';
import { ExplainPlanArtifact } from '../artifacts.ts';
import { DatabaseHealthTool } from '../database-health/database-health.ts';
import { UsageError } from '../errors.ts';
import { ExplainPlanTool } from '../explain/explain-plan.ts';
import type { HypotheticalIndex } from '../explain/hypothetical-index.ts';
import { checkHypotheticalIndexes } from '../explain/hypothetical-index.ts';
import type { AdvisorResult } from '../index/advisor-result.ts';
import { DatabaseTuningAdvisor } from '../index/dta-calc.ts';
import { MAX_NUM_INDEX_TUNING_QUERIES } from '../index/index-opt-base.ts';
import { TextPresentation } from '../index/presentation.ts';
import { toJson } from '../json.ts';
import { decodeArrayColumns } from '../sql/array-types.ts';
import { HYPOPG_RESET, checkExtension, requireHypopg } from '../sql/extension-utils.ts';
import type { SqlExecutor } from '../sql/safe-sql.ts';
import { TopQueriesCalc } from '../top-queries/top-queries-calc.ts';
import { formatError, formatTextResponse } from './result.ts';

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

// Only SQL that names hypopg can create hypothetical indexes in restricted mode, so the text gate saves a catalog query per call.
const HYPOPG_MENTION = /hypopg/iu;

export async function executeSql(sqlDriver: SqlExecutor, sql: string): Promise<CallToolResult> {
  const cleanup = HYPOPG_MENTION.test(sql) && (await checkExtension(sqlDriver, 'hypopg', false)).isInstalled;
  const table = await sqlDriver.executeTable(sql, false, cleanup ? { cleanup: HYPOPG_RESET } : {});
  const { columns, rows } = await decodeArrayColumns(sqlDriver, table);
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
  // Thrown, not returned: every failure of a tool with an outputSchema reaches the handler, which sets isError.
  // TextPresentation.analyzeQueries rejects an empty list.
  if (queries.length > MAX_NUM_INDEX_TUNING_QUERIES) {
    throw new UsageError(`Please provide a list of up to ${MAX_NUM_INDEX_TUNING_QUERIES} queries to analyze.`);
  }

  const indexTuning = new DatabaseTuningAdvisor(sqlDriver);
  const dtaTool = new TextPresentation(indexTuning);
  const result = await dtaTool.analyzeQueries(queries, maxIndexSizeMb);
  return advisorResponse(result);
}

export async function analyzeDbHealth(sqlDriver: SqlExecutor, healthType: string): Promise<CallToolResult> {
  const healthTool = new DatabaseHealthTool(sqlDriver);
  return formatTextResponse(await healthTool.health(healthType));
}

export async function getTopQueries(sqlDriver: SqlExecutor, sortBy: string, limit: number): Promise<CallToolResult> {
  const topQueriesTool = new TopQueriesCalc(sqlDriver);

  if (sortBy === 'resources') {
    return formatTextResponse(await topQueriesTool.getTopResourceQueries());
  }
  if (sortBy === 'mean_time' || sortBy === 'total_time') {
    return formatTextResponse(
      await topQueriesTool.getTopQueriesByTime(limit, sortBy === 'mean_time' ? 'mean' : 'total')
    );
  }
  return formatError("Invalid sort criteria. Please use 'resources' or 'mean_time' or 'total_time'.");
}
