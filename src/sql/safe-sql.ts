import type { Identifier } from './literal.ts';
import { paramSqlToQuery } from './literal.ts';
import { QueryValidator } from './query-validator.ts';
import { shadowPrecheck } from './shadow-check.ts';
import type { DbConnPool, QueryExecutor, QueryOptions, ResultSet, Row, SqlExecutor, Table } from './sql-driver.ts';

const SQL_COMMENT_PREFIX = '/* postgres-mcp */';

export type { QueryExecutor, SqlExecutor } from './sql-driver.ts';
export { poolCacheKey } from './sql-driver.ts';

/**
 * The options of every restricted call, a one-shot query and a transaction alike: it runs in a restricted session in a
 * READ ONLY transaction, whatever the inner driver was built with.
 */
const RESTRICTED_SESSION = { restrictedSession: true, readOnly: true } as const;

/** The rows of the last statement's result; empty when it returned no rows or no result set. */
export async function queryRows(executor: QueryExecutor, query: string): Promise<Row[]> {
  return (await executor.executeResultSet(query)).rows;
}

/** The statement as restricted mode sends it. */
function prefix(query: string): string {
  return `${SQL_COMMENT_PREFIX} ${query}`;
}

/** Wraps an executor so only read-only, allowlisted SQL reaches the database. */
class SafeQueryExecutor<E extends QueryExecutor = QueryExecutor> implements QueryExecutor {
  protected readonly inner: E;
  /** Roles whose members' objects the precheck trusts like a superuser's (`shadowPrecheck`). */
  protected readonly trustedRoles: readonly string[];

  get pool(): DbConnPool | undefined {
    return this.inner.pool;
  }

  constructor(inner: E, trustedRoles: readonly string[]) {
    this.inner = inner;
    this.trustedRoles = trustedRoles;
  }

  async executeResultSet(query: string, params: readonly unknown[] | null = null): Promise<ResultSet> {
    return await this.restricted(query, (prefixed, checkedOptions) =>
      this.inner.executeResultSet(prefixed, params, checkedOptions)
    );
  }

  async executeTable(query: string): Promise<Table> {
    return await this.restricted(query, (prefixed, checkedOptions) =>
      this.inner.executeTable(prefixed, checkedOptions)
    );
  }

  /** Checks the query, then runs it prefixed. */
  protected async restricted<T>(
    query: string,
    run: (prefixed: string, options: QueryOptions) => Promise<T>
  ): Promise<T> {
    const validator = new QueryValidator();
    await validator.validate(query);
    const options: QueryOptions = {
      ...RESTRICTED_SESSION,
      precheck: shadowPrecheck(validator.names, this.trustedRoles),
    };
    const prefixed = prefix(query);
    return await run(prefixed, options);
  }
}

/** A SafeQueryExecutor that can also open a transaction, whose queries are validated and prefixed too. */
export class SafeSqlDriver extends SafeQueryExecutor<SqlExecutor> implements SqlExecutor {
  async transaction<R>(fn: (tx: QueryExecutor) => Promise<R>): Promise<R> {
    return await this.inner.transaction((tx) => fn(new SafeQueryExecutor(tx, this.trustedRoles)), RESTRICTED_SESSION);
  }

  async parameterTypes(query: string): Promise<number[]> {
    return await this.restricted(query, (prefixed, { restrictedSession, precheck }) =>
      this.inner.parameterTypes(prefixed, { restrictedSession, precheck })
    );
  }

  static sqlToQuery(sql: string | Identifier): string {
    return typeof sql === 'string' ? sql : sql.toSql();
  }

  static paramSqlToQuery(query: string, params: readonly unknown[]): string {
    return SafeSqlDriver.sqlToQuery(paramSqlToQuery(query, params));
  }

  static executeParamQuery(
    sqlDriver: QueryExecutor,
    query: string,
    params?: readonly unknown[] | null
  ): Promise<Row[]> {
    if (params && params.length > 0) {
      return queryRows(sqlDriver, SafeSqlDriver.paramSqlToQuery(query, params));
    }
    return queryRows(sqlDriver, query);
  }
}
