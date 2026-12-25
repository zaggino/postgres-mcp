import { z } from 'zod';

import { advisorResultSchema } from '../index/advisor-result.ts';
import { DatabaseTuningAdvisor } from '../index/dta-calc.ts';
import { MAX_NUM_INDEX_TUNING_QUERIES } from '../index/index-opt-base.ts';
import { TextPresentation } from '../index/presentation.ts';
import { DatabaseTool } from './define.ts';

const WRITES_NOTE =
  'UPDATE, DELETE, MERGE and INSERT ... SELECT are analyzed in unrestricted mode only. ' +
  'Costs leave out the upkeep an index adds to writes.';

const maxIndexSizeSchema = z.number().int().positive().default(10_000).describe('Max index size in MB');

export const analyzeWorkloadIndexesTool = DatabaseTool.structured({
  name: 'analyze_workload_indexes',
  description: `Analyze frequently executed queries in the database and recommend optimal indexes. ${WRITES_NOTE}`,
  inputSchema: {
    max_index_size_mb: maxIndexSizeSchema,
  },
  annotations: { title: 'Analyze Workload Indexes', readOnlyHint: true },
  outputSchema: advisorResultSchema,
  errorLog: 'Error analyzing workload',
  body: (sqlDriver, { max_index_size_mb }) =>
    new TextPresentation(new DatabaseTuningAdvisor(sqlDriver)).analyzeWorkload(max_index_size_mb),
});

export const analyzeQueryIndexesTool = DatabaseTool.structured({
  name: 'analyze_query_indexes',
  description: `Analyze a list of (up to ${MAX_NUM_INDEX_TUNING_QUERIES}) SQL queries and recommend optimal indexes. ${WRITES_NOTE}`,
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
