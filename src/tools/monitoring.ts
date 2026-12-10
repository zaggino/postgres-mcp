import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import { DatabaseHealthTool, HEALTH_TYPES } from '../database-health/database-health.ts';
import { PG_STAT_STATEMENTS } from '../sql/extension-utils.ts';
import type { SqlExecutor } from '../sql/safe-sql.ts';
import { TopQueriesCalc } from '../top-queries/top-queries-calc.ts';
import type { ToolArgs } from './define.ts';
import { defineDatabaseTool } from './define.ts';
import { formatTextResponse } from './result.ts';

const HEALTH_DESCRIPTION =
  'Analyzes database health. Here are the available health checks:\n' +
  '- index - checks for invalid, duplicate, and bloated indexes\n' +
  '- connection - checks the number of connection and their utilization\n' +
  '- vacuum - checks vacuum health for transaction id wraparound\n' +
  '- sequence - checks sequences at risk of exceeding their maximum value\n' +
  '- replication - checks replication health including lag and slots\n' +
  '- buffer - checks for buffer cache hit rates for indexes and tables\n' +
  '- constraint - checks for invalid constraints\n' +
  '- all - runs all checks\n' +
  "You can optionally specify a single health check or a comma-separated list of health checks. The default is 'all' checks.";

export const analyzeDbHealthTool = defineDatabaseTool({
  name: 'analyze_db_health',
  description: HEALTH_DESCRIPTION,
  inputSchema: {
    health_type: z
      .string()
      .default('all')
      .describe(`Optional. Valid values are: ${HEALTH_TYPES.toSorted().join(', ')}.`),
  },
  annotations: { title: 'Analyze Database Health', readOnlyHint: true },
  errorLog: 'Error analyzing database health',
  body: async (sqlDriver, { health_type }) =>
    formatTextResponse(await new DatabaseHealthTool(sqlDriver).health(health_type)),
});

const getTopQueriesInput = {
  sort_by: z
    .enum(['resources', 'total_time', 'mean_time'])
    .default('resources')
    .describe(
      "Ranking criteria: 'total_time' ranks by total execution time, 'mean_time' by mean execution time per call, " +
        "'resources' by resource use"
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .default(10)
    .describe('Number of queries to return when ranking based on mean_time or total_time'),
};

async function getTopQueries(
  sqlDriver: SqlExecutor,
  { sort_by, limit }: ToolArgs<typeof getTopQueriesInput>
): Promise<CallToolResult> {
  const topQueriesTool = new TopQueriesCalc(sqlDriver);

  switch (sort_by) {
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
      const unreachable: never = sort_by;
      throw new Error(`Unknown sort_by: ${String(unreachable)}`);
    }
  }
}

export const getTopQueriesTool = defineDatabaseTool({
  name: 'get_top_queries',
  description: `Reports the slowest or most resource-intensive queries using data from the '${PG_STAT_STATEMENTS}' extension.`,
  inputSchema: getTopQueriesInput,
  annotations: { title: 'Get Top Queries', readOnlyHint: true },
  errorLog: 'Error getting slow queries',
  body: getTopQueries,
});
