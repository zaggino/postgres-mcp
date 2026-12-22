import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import type { ExplainPlanArtifact, HypotheticalPlanComparison } from '../artifacts.ts';
import { ErrorResult } from '../artifacts.ts';
import { errorMessage } from '../errors.ts';
import { ExplainPlanTool } from '../explain/explain-plan.ts';
import { checkHypotheticalIndexes, INDEX_METHODS } from '../explain/hypothetical-index.ts';
import { toJson } from '../json.ts';
import { decodeArrayColumns } from '../sql/array-types.ts';
import { AccessMode } from '../sql/driver-factory.ts';
import { requireHypopg } from '../sql/extension-utils.ts';
import type { SqlExecutor } from '../sql/safe-sql.ts';
import type { Table } from '../sql/sql-driver.ts';
import { endsTransaction, returnsRows, standaloneStatement } from '../sql/standalone.ts';
import type { ToolArgs } from './define.ts';
import { DatabaseTool } from './define.ts';
import { formatError, formatTextResponse } from './result.ts';

const HYPOTHETICAL_INDEXES_DESCRIPTION = `Hypothetical indexes to simulate, e.g. [{"table": "users", "columns": ["email"]}, {"table": "orders", "columns": ["user_id", "created_at"], "using": "btree"}]. The result shows the current plan, the plan with these indexes, and the difference. Omit, or pass an empty list or null, for none.`;

const hypotheticalIndexSchema = z.strictObject({
  table: z.string().min(1).describe("Table to add the index to, e.g. 'users'"),
  columns: z
    .array(z.string().min(1))
    .min(1)
    .describe("Columns or expressions to index, in order, e.g. ['last_name', 'first_name'] or ['LOWER(email)']"),
  using: z
    .string()
    .min(1)
    .optional()
    .describe(
      `Index method: ${INDEX_METHODS.join(', ')} (the methods hypopg supports; bloom needs its extension), 'btree' by default`
    ),
});

const explainQueryInput = {
  sql: z.string().describe('SQL query to explain'),
  analyze: z
    .boolean()
    .default(false)
    .describe(
      'When True, actually runs the query to show real execution statistics instead of estimates. ' +
        'Takes longer but provides more accurate information.'
    ),
  hypothetical_indexes: z
    .array(hypotheticalIndexSchema)
    .nullable()
    .default([])
    .describe(HYPOTHETICAL_INDEXES_DESCRIPTION),
};

async function explainQuery(
  sqlDriver: SqlExecutor,
  { sql, analyze, hypothetical_indexes }: ToolArgs<typeof explainQueryInput>
): Promise<CallToolResult> {
  const hypotheticalIndexes = hypothetical_indexes ?? [];
  const explainTool = new ExplainPlanTool(sqlDriver);
  let result: ExplainPlanArtifact | HypotheticalPlanComparison | ErrorResult;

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

  if (result instanceof ErrorResult) {
    return formatError(result);
  }
  return formatTextResponse(result.toText());
}

export const explainQueryTool = DatabaseTool.text({
  name: 'explain_query',
  description:
    'Explains the execution plan for a SQL query, showing how the database will execute it and provides detailed cost estimates. With hypothetical indexes, it shows the current plan, the plan with those indexes, and what changed between them.',
  inputSchema: explainQueryInput,
  annotations: { title: 'Explain Query', readOnlyHint: true },
  errorLog: 'Error explaining query',
  body: explainQuery,
});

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

/** `sql` tells a result set with no columns and no rows from no result set; pg reports both alike. */
async function formatTable({ columns, rows }: Table, sql: string): Promise<CallToolResult> {
  if (columns.length === 0 && rows.length === 0 && !(await returnsRows(sql))) {
    return formatTextResponse('No results');
  }
  const keys = uniqueColumnKeys(columns.map((column) => column.name));
  const objects = rows.map((row) => Object.fromEntries(keys.map((key, index) => [key, row[index]])));
  return formatTextResponse(toJson(objects));
}

/**
 * The result of SQL that has taken effect when the lookup of its array types failed. It is no error, because the caller
 * could then run the SQL again: the arrays stay text and a second content item says so.
 */
async function formatUndecoded(table: Table, sql: string, error: unknown): Promise<CallToolResult> {
  const warning = `Warning: array values are shown as Postgres text because looking up their types failed: ${errorMessage(error)}. The SQL has already run; do not run it again because of this.`;
  return { content: [...(await formatTable(table, sql)).content, { type: 'text', text: warning }] };
}

const executeSqlInput = {
  sql: z.string().describe('SQL to run'),
};

/** Exported for the tests, which call the body directly. */
export async function executeSql(
  sqlDriver: SqlExecutor,
  { sql }: ToolArgs<typeof executeSqlInput>
): Promise<CallToolResult> {
  const decoded = await sqlDriver.transaction(async (tx) => {
    const table = await tx.executeTable(sql);
    try {
      return await decodeArrayColumns(table, tx);
    } catch (error) {
      throw new ResultProcessingError(error);
    }
  });
  return await formatTable(decoded, sql);
}

/** Runs SQL that ends the call's transaction itself. */
async function executeCommittingSql(sqlDriver: SqlExecutor, sql: string): Promise<CallToolResult> {
  const committed: { table: Table | null } = { table: null };
  try {
    const decoded = await sqlDriver.transaction(async (tx) => {
      const table = await tx.executeTable(sql);
      // The SQL may have opened another transaction, which a failed lookup would roll back. The lookup stays on this
      // connection because the session reset drops the types of temporary tables.
      await tx.executeTable('COMMIT');
      committed.table = table;
      return await decodeArrayColumns(table, tx);
    });
    return await formatTable(decoded, sql);
  } catch (error) {
    if (committed.table) {
      return await formatUndecoded(committed.table, sql, error);
    }
    throw error;
  }
}

/**
 * The body in unrestricted mode, which also runs the statements Postgres refuses inside a transaction, and SQL that
 * ends the call's transaction itself.
 */
async function executeAnySql(sqlDriver: SqlExecutor, args: ToolArgs<typeof executeSqlInput>): Promise<CallToolResult> {
  const standalone = await standaloneStatement(args.sql);
  if (!standalone) {
    return (await endsTransaction(args.sql))
      ? await executeCommittingSql(sqlDriver, args.sql)
      : await executeSql(sqlDriver, args);
  }
  let table: Table;
  try {
    table = await sqlDriver.executeTable(args.sql, { autocommit: true });
  } catch (error) {
    if (standalone.failureHint !== null) {
      return formatError(new ErrorResult(`${errorMessage(error)}\n${standalone.failureHint}`, { cause: error }));
    }
    throw error;
  }
  try {
    return await formatTable(await decodeArrayColumns(table, sqlDriver), args.sql);
  } catch (error) {
    return await formatUndecoded(table, args.sql, error);
  }
}

/** Described and annotated by the access mode: only unrestricted mode can write. */
export function executeSqlTool(accessMode: AccessMode): DatabaseTool {
  return DatabaseTool.text({
    name: 'execute_sql',
    ...(accessMode === AccessMode.UNRESTRICTED
      ? {
          description:
            'Execute any SQL query. Send a statement that cannot run in a transaction (VACUUM, CREATE INDEX CONCURRENTLY, CREATE DATABASE, a CALL or DO that commits, ...) on its own, not with others.',
          annotations: { title: 'Execute SQL', destructiveHint: true },
          body: executeAnySql,
        }
      : {
          description: 'Execute a read-only SQL query',
          annotations: { title: 'Execute SQL (Read-Only)', readOnlyHint: true },
          body: executeSql,
        }),
    inputSchema: executeSqlInput,
    errorLog: 'Error executing query',
  });
}
