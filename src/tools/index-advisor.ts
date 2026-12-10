import { z } from 'zod';

import { advisorResultSchema } from '../index/advisor-result.ts';
import { DatabaseTuningAdvisor } from '../index/dta-calc.ts';
import { MAX_NUM_INDEX_TUNING_QUERIES } from '../index/index-opt-base.ts';
import { TextPresentation } from '../index/presentation.ts';
import { defineStructuredDatabaseTool } from './define.ts';

const maxIndexSizeSchema = z.number().int().positive().default(10_000).describe('Max index size in MB');

export const analyzeWorkloadIndexesTool = defineStructuredDatabaseTool({
  name: 'analyze_workload_indexes',
  description: 'Analyze frequently executed queries in the database and recommend optimal indexes',
  inputSchema: {
    max_index_size_mb: maxIndexSizeSchema,
  },
  annotations: { title: 'Analyze Workload Indexes', readOnlyHint: true },
  outputSchema: advisorResultSchema,
  errorLog: 'Error analyzing workload',
  body: (sqlDriver, { max_index_size_mb }) =>
    new TextPresentation(new DatabaseTuningAdvisor(sqlDriver)).analyzeWorkload(max_index_size_mb),
});

export const analyzeQueryIndexesTool = defineStructuredDatabaseTool({
  name: 'analyze_query_indexes',
  description: `Analyze a list of (up to ${MAX_NUM_INDEX_TUNING_QUERIES}) SQL queries and recommend optimal indexes`,
  inputSchema: {
    queries: z.array(z.string()).min(1).max(MAX_NUM_INDEX_TUNING_QUERIES).describe('List of Query strings to analyze'),
    max_index_size_mb: maxIndexSizeSchema,
  },
  annotations: { title: 'Analyze Query Indexes', readOnlyHint: true },
  outputSchema: advisorResultSchema,
  errorLog: 'Error analyzing queries',
  body: (sqlDriver, { queries, max_index_size_mb }) =>
    new TextPresentation(new DatabaseTuningAdvisor(sqlDriver)).analyzeQueries(queries, max_index_size_mb),
});
