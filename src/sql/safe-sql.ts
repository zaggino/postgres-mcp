import type { Identifier } from './literal.ts';
import { paramSqlToQuery } from './literal.ts';
import { QueryValidator } from './query-validator.ts';
import { DEFAULT_TRUSTED_ROLES, shadowPrecheck } from './shadow-check.ts';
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

export type { SqlExecutor } from './sql-driver.ts';
export { poolCacheKey } from './sql-driver.ts';

/** The rows of the last statement's result; empty when it returned no rows or no result set. */
export async function queryRows(executor: SqlExecutor, query: string): Promise<Row[]> {
  return (await executor.executeResultSet(query)).rows;
}

/** The statement as restricted mode sends it. */
function prefix(query: string): string {
  return `${SQL_COMMENT_PREFIX} ${query}`;
}

/** Wraps an executor so only read-only, allowlisted SQL reaches the database. */
export class SafeSqlDriver implements SqlExecutor {
  readonly sqlDriver: SqlExecutor;
  /** Roles whose members' objects the precheck trusts like a superuser's (`shadowPrecheck`). */
  readonly trustedRoles: readonly string[];

  get pool(): DbConnPool | undefined {
    return this.sqlDriver.pool;
  }

  constructor(sqlDriver: SqlExecutor, trustedRoles: readonly string[] = DEFAULT_TRUSTED_ROLES) {
    this.sqlDriver = sqlDriver;
    this.trustedRoles = trustedRoles;
  }

  // The read-only argument of both execute methods is accepted for interface compatibility but ignored:
  // restricted mode always runs read-only.
  async executeResultSet(
    query: string,
    params: readonly unknown[] | null = null,
    _forceReadonly = true
  ): Promise<ResultSet> {
    return await this.#restricted(query, (prefixed, checkedOptions) =>
      this.sqlDriver.executeResultSet(prefixed, params, true, checkedOptions)
    );
  }

  // The transform's own queries run through a SafeSqlDriver too, so they are validated and prefixed.
  async executeTable(query: string, _forceReadonly = true, { transform }: TableOptions = {}): Promise<Table> {
    return await this.#restricted(query, (prefixed, checkedOptions) =>
      this.sqlDriver.executeTable(
        prefixed,
        true,
        // The outer #restricted maps the timeout, so the nested SafeSqlDriver's errors need no mapping.
        transform
          ? {
              ...checkedOptions,
              transform: (table, executor) => transform(table, new SafeSqlDriver(executor, this.trustedRoles)),
            }
          : checkedOptions
      )
    );
  }

  /** Checks the query, then runs it prefixed. */
  async #restricted<T>(query: string, run: (prefixed: string, options: QueryOptions) => Promise<T>): Promise<T> {
    const validator = new QueryValidator();
    await validator.validate(query);
    const options: QueryOptions = {
      restrictedSession: true,
      precheck: shadowPrecheck(validator.names, this.trustedRoles),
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
