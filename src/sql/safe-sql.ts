import type { Identifier } from './literal.ts';
import { paramSqlToQuery } from './literal.ts';
import { QueryValidator } from './query-validator.ts';
import { shadowPrecheck } from './shadow-check.ts';
import type { DbConnPool, QueryExecutor, QueryOptions, ResultSet, Row, SqlExecutor, Table } from './sql-driver.ts';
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

export type { QueryExecutor, SqlExecutor } from './sql-driver.ts';
export { poolCacheKey } from './sql-driver.ts';

/** The session options of every restricted call, a one-shot query and a transaction alike. */
const RESTRICTED_SESSION = { restrictedSession: true } as const;

/** The rows of the last statement's result; empty when it returned no rows or no result set. */
export async function queryRows(executor: QueryExecutor, query: string): Promise<Row[]> {
  return (await executor.executeResultSet(query)).rows;
}

/** The statement as restricted mode sends it. */
function prefix(query: string): string {
  return `${SQL_COMMENT_PREFIX} ${query}`;
}

// A nested SafeQueryExecutor's errors need no mapping: the outermost call maps the timeout once.
async function mapTimeout<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof QueryTimeoutError) {
      throw new RestrictedQueryTimeoutError(error.seconds, { cause: error.cause });
    }
    throw error;
  }
}

/** Wraps an executor so only read-only, allowlisted SQL reaches the database. */
class SafeQueryExecutor implements QueryExecutor {
  readonly #inner: QueryExecutor;
  /** Roles whose members' objects the precheck trusts like a superuser's (`shadowPrecheck`). */
  readonly #trustedRoles: readonly string[];

  get pool(): DbConnPool | undefined {
    return this.#inner.pool;
  }

  constructor(inner: QueryExecutor, trustedRoles: readonly string[]) {
    this.#inner = inner;
    this.#trustedRoles = trustedRoles;
  }

  async executeResultSet(query: string, params: readonly unknown[] | null = null): Promise<ResultSet> {
    return await this.#restricted(query, (prefixed, checkedOptions) =>
      this.#inner.executeResultSet(prefixed, params, checkedOptions)
    );
  }

  async executeTable(query: string): Promise<Table> {
    return await this.#restricted(query, (prefixed, checkedOptions) =>
      this.#inner.executeTable(prefixed, checkedOptions)
    );
  }

  /** Checks the query, then runs it prefixed. */
  async #restricted<T>(query: string, run: (prefixed: string, options: QueryOptions) => Promise<T>): Promise<T> {
    const validator = new QueryValidator();
    await validator.validate(query);
    const options: QueryOptions = {
      ...RESTRICTED_SESSION,
      precheck: shadowPrecheck(validator.names, this.#trustedRoles),
    };
    const prefixed = prefix(query);
    return await mapTimeout(() => run(prefixed, options));
  }
}

/** A SafeQueryExecutor that can also open a transaction, whose queries are validated and prefixed too. */
export class SafeSqlDriver extends SafeQueryExecutor implements SqlExecutor {
  readonly #inner: SqlExecutor;
  readonly #trustedRoles: readonly string[];

  constructor(inner: SqlExecutor, trustedRoles: readonly string[]) {
    super(inner, trustedRoles);
    this.#inner = inner;
    this.#trustedRoles = trustedRoles;
  }

  async transaction<R>(fn: (tx: QueryExecutor) => Promise<R>): Promise<R> {
    return await mapTimeout(() =>
      this.#inner.transaction((tx) => fn(new SafeQueryExecutor(tx, this.#trustedRoles)), RESTRICTED_SESSION)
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
