import type { Identifier } from './literal.ts';
import { paramSqlToQuery } from './literal.ts';
import { QueryValidator } from './query-validator.ts';
import { shadowPrecheck } from './shadow-check.ts';
import type { DbConnPool, QueryOptions, ResultSet, Row, SqlExecutor, Table, TableOptions } from './sql-driver.ts';
import { QueryTimeoutError } from './sql-driver.ts';

const SQL_COMMENT_PREFIX = '/* postgres-mcp */';

/** The timeout error as upstream words it in restricted mode. */
export class RestrictedQueryTimeoutError extends QueryTimeoutError {
  constructor(seconds: number, options?: { cause?: unknown }) {
    super(seconds, options);
    this.message = `Query execution timed out after ${seconds} seconds in restricted mode. Consider simplifying your query or increasing the timeout.`;
    this.name = 'RestrictedQueryTimeoutError';
  }
}

export { QueryValidationError } from './query-validator.ts';
export type { SqlExecutor } from './sql-driver.ts';
export { poolCacheKey } from './sql-driver.ts';

/** The rows of the last statement's result; empty when it returned no rows or no result set. */
export async function queryRows(executor: SqlExecutor, query: string, options?: QueryOptions): Promise<Row[]> {
  return (await executor.executeResultSet(query, null, false, options)).rows;
}

/** The statement as restricted mode sends it. */
function prefix(query: string): string {
  return `${SQL_COMMENT_PREFIX} ${query}`;
}

/** Wraps an executor so only read-only, allowlisted SQL reaches the database. */
export class SafeSqlDriver implements SqlExecutor {
  readonly sqlDriver: SqlExecutor;

  get pool(): DbConnPool | undefined {
    return this.sqlDriver.pool;
  }

  constructor(sqlDriver: SqlExecutor) {
    this.sqlDriver = sqlDriver;
  }

  // The read-only argument of both execute methods is accepted for interface compatibility but ignored:
  // restricted mode always runs read-only. A cleanup statement passes the same checks as the query.
  async executeResultSet(
    query: string,
    params: readonly unknown[] | null = null,
    _forceReadonly = true,
    options: QueryOptions = {}
  ): Promise<ResultSet> {
    return await this.#restricted(query, options, (prefixed, checkedOptions) =>
      this.sqlDriver.executeResultSet(prefixed, params, true, checkedOptions)
    );
  }

  // The transform's own queries run through a SafeSqlDriver too, so they are validated and prefixed.
  async executeTable(
    query: string,
    _forceReadonly = true,
    { transform, ...options }: TableOptions = {}
  ): Promise<Table> {
    return await this.#restricted(query, options, (prefixed, checkedOptions) =>
      this.sqlDriver.executeTable(
        prefixed,
        true,
        // The outer #restricted maps the timeout, so the nested SafeSqlDriver's errors need no mapping.
        transform
          ? { ...checkedOptions, transform: (table, executor) => transform(table, new SafeSqlDriver(executor)) }
          : checkedOptions
      )
    );
  }

  /** Checks the cleanup and the query, then runs the query with both prefixed. */
  async #restricted<T>(
    query: string,
    { cleanup }: QueryOptions,
    run: (prefixed: string, options: QueryOptions) => Promise<T>
  ): Promise<T> {
    const validator = new QueryValidator();
    if (cleanup !== undefined) {
      await validator.validate(cleanup);
    }
    await validator.validate(query);
    const options: QueryOptions = {
      restrictedSession: true,
      precheck: shadowPrecheck(validator.names),
      ...(cleanup === undefined ? {} : { cleanup: prefix(cleanup) }),
    };
    const prefixed = prefix(query);
    try {
      return await run(prefixed, options);
    } catch (error) {
      if (error instanceof QueryTimeoutError) {
        throw new RestrictedQueryTimeoutError(error.seconds, { cause: error.cause });
      }
      throw error;
    }
  }

  static sqlToQuery(sql: string | Identifier): string {
    return typeof sql === 'string' ? sql : sql.toSql();
  }

  static paramSqlToQuery(query: string, params: readonly unknown[]): string {
    return SafeSqlDriver.sqlToQuery(paramSqlToQuery(query, params));
  }

  static executeParamQuery(sqlDriver: SqlExecutor, query: string, params?: readonly unknown[] | null): Promise<Row[]> {
    if (params && params.length > 0) {
      return queryRows(sqlDriver, SafeSqlDriver.paramSqlToQuery(query, params));
    }
    return queryRows(sqlDriver, query);
  }
}
