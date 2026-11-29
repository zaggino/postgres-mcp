import { errorMessage } from '../errors.ts';
import type { JsonObject } from '../json.ts';
import { isJsonObject } from '../json.ts';
import {
  ALLOWED_EXTENSIONS,
  ALLOWED_FUNCTIONS,
  ALLOWED_NODE_TYPES,
  ALLOWED_STMT_TYPES,
  STRUCT_FIELD_TYPES,
} from './allowlists.ts';
import { parseIndexStmt } from './index-definition.ts';
import type { Identifier } from './literal.ts';
import { paramSqlToQuery } from './literal.ts';
import type { RawStmtJson } from './pg-ast.ts';
import { asWrappedNode, parseSql, SqlParseError } from './pg-ast.ts';
import type { DbConnPool, QueryOptions, ResultSet, Row, Table, TableOptions } from './sql-driver.ts';
import { QueryTimeoutError } from './sql-driver.ts';

const PG_CATALOG_PATTERN = /^pg_catalog\.(?<name>.+)$/u;
const STMT_NOT_ALLOWED =
  'Only SELECT, ANALYZE, VACUUM, EXPLAIN, SHOW and other read-only statements are allowed. Received';
const SQL_COMMENT_PREFIX = '/* postgres-mcp */';

/** The timeout error as upstream words it in restricted mode. */
export class RestrictedQueryTimeoutError extends QueryTimeoutError {
  constructor(seconds: number, options?: { cause?: unknown }) {
    super(seconds, options);
    this.message = `Query execution timed out after ${seconds} seconds in restricted mode. Consider simplifying your query or increasing the timeout.`;
    this.name = 'RestrictedQueryTimeoutError';
  }
}

/** What SafeSqlDriver wraps; a SqlDriver satisfies it. */
export interface SqlExecutor {
  /** The connection pool behind the executor, when it has one; keys per-connection caches. */
  readonly pool?: DbConnPool;
  /** The last statement's columns and rows; no columns means it returned no result set. */
  executeResultSet: (
    query: string,
    params?: readonly unknown[] | null,
    forceReadonly?: boolean,
    options?: QueryOptions
  ) => Promise<ResultSet>;
  /** Like executeResultSet without parameters, with rows as arrays so duplicate column names keep every value. */
  executeTable: (query: string, forceReadonly?: boolean, options?: TableOptions) => Promise<Table>;
}

/**
 * The key of a per-connection cache: the executor's pool; an executor without a pool is its own key. Read it after
 * the first query too: a driver built from a URL creates its pool lazily.
 */
export function poolCacheKey(executor: SqlExecutor): DbConnPool | SqlExecutor {
  return executor.pool ?? executor;
}

/** The rows of the last statement's result; empty when it returned no rows or no result set. */
export async function queryRows(executor: SqlExecutor, query: string, options?: QueryOptions): Promise<Row[]> {
  return (await executor.executeResultSet(query, null, false, options)).rows;
}

function functionName(funcname: unknown): string {
  if (!Array.isArray(funcname)) {
    return '';
  }
  return funcname
    .map((part) => {
      const node = asWrappedNode(part);
      if (node?.type !== 'String') {
        throw new Error('Function name part is not a string');
      }
      return typeof node.fields.sval === 'string' ? node.fields.sval : '';
    })
    .join('.')
    .toLowerCase();
}

/** The text of a string constant, or undefined when the value is not one. */
function stringConstant(value: unknown): string | undefined {
  const node = asWrappedNode(value);
  return node?.type === 'A_Const' && isJsonObject(node.fields.sval) && typeof node.fields.sval.sval === 'string'
    ? node.fields.sval.sval
    : undefined;
}

function isStringConstant(value: unknown): boolean {
  return stringConstant(value) !== undefined;
}

function checkLikePattern(fields: JsonObject): void {
  if ((fields.kind === 'AEXPR_LIKE' || fields.kind === 'AEXPR_ILIKE') && !isStringConstant(fields.rexpr)) {
    throw new Error('LIKE pattern must be a constant string');
  }
}

/** The string constant a call argument is, also when passed by name (`sql_order => '...'`), or undefined. */
function constantStringArgument(arg: unknown): string | undefined {
  const node = asWrappedNode(arg);
  return stringConstant(node?.type === 'NamedArgExpr' ? node.fields.arg : arg);
}

/**
 * hypopg_create_index takes its CREATE INDEX as a string, which the walk would otherwise pass as an opaque constant:
 * it must be one constant CREATE INDEX on a table (see parseIndexStmt), and the expressions of its elements and INCLUDE
 * columns and its predicate pass the same allowlists as the statement around it.
 */
function checkHypotheticalIndexDefinition(args: unknown): void {
  const list: readonly unknown[] = Array.isArray(args) ? args : [];
  const definition = list.length === 1 ? constantStringArgument(list[0]) : undefined;
  if (definition === undefined) {
    throw new Error('hypopg_create_index takes one constant CREATE INDEX');
  }
  const { elements, including, whereClause } = parseIndexStmt(definition);
  for (const element of [...elements, ...including]) {
    validateValue(element.expr);
  }
  validateValue(whereClause);
}

function checkFunctionCall(fields: JsonObject): void {
  const name = functionName(fields.funcname);
  const unqualified = PG_CATALOG_PATTERN.exec(name)?.groups?.name ?? name;
  if (!ALLOWED_FUNCTIONS.has(unqualified)) {
    throw new Error(`Function ${name} is not allowed`);
  }
  if (unqualified === 'hypopg_create_index') {
    checkHypotheticalIndexDefinition(fields.args);
  }
}

function checkExplain(fields: JsonObject): void {
  const options = Array.isArray(fields.options) ? fields.options : [];
  for (const option of options) {
    const node = asWrappedNode(option);
    if (node?.type === 'DefElem' && node.fields.defname === 'analyze') {
      throw new Error('EXPLAIN ANALYZE is not supported');
    }
  }
}

function checkNodeRules(type: string, fields: JsonObject): void {
  switch (type) {
    case 'A_Expr': {
      checkLikePattern(fields);
      break;
    }
    case 'FuncCall': {
      checkFunctionCall(fields);
      break;
    }
    case 'SelectStmt': {
      if (Array.isArray(fields.lockingClause) && fields.lockingClause.length) {
        throw new Error('Locking clause on select is prohibited');
      }
      break;
    }
    case 'ExplainStmt': {
      checkExplain(fields);
      break;
    }
    case 'CreateExtensionStmt': {
      if (typeof fields.extname !== 'string' || !ALLOWED_EXTENSIONS.has(fields.extname)) {
        throw new Error(`CREATE EXTENSION ${String(fields.extname)} is not supported`);
      }
      break;
    }
    default: {
      break;
    }
  }
}

function validateNode(type: string, fields: JsonObject): void {
  // pglast models a List as a plain tuple, so it is traversed, not allowlisted.
  if (type !== 'List') {
    if (!ALLOWED_NODE_TYPES.has(type)) {
      throw new Error(`Node type ${type} is not allowed`);
    }
    checkNodeRules(type, fields);
  }
  const structFields = STRUCT_FIELD_TYPES.get(type);
  for (const [name, value] of Object.entries(fields)) {
    validateValue(value, structFields?.get(name));
  }
}

/**
 * Validates a field value at any depth. A value is a scalar, an array, a
 * wrapped node (`{ NodeType: {...} }`), an empty object (a NULL list item), or
 * a bare struct whose node type is only known from the owning field
 * (STRUCT_FIELD_TYPES). Anything else is rejected, never skipped.
 */
function validateValue(value: unknown, structType?: string): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      validateValue(item);
    }
    return;
  }
  if (!isJsonObject(value)) {
    return;
  }
  const node = asWrappedNode(value);
  if (node) {
    validateNode(node.type, node.fields);
  } else if (structType !== undefined) {
    validateNode(structType, value);
  } else if (Object.keys(value).length > 0) {
    throw new Error('Unrecognised structure in parse tree');
  }
}

function validateStatement(raw: RawStmtJson): void {
  const inner = asWrappedNode(raw.stmt);
  if (!(inner && ALLOWED_STMT_TYPES.has(inner.type))) {
    throw new Error(`${STMT_NOT_ALLOWED} statement type: ${inner?.type ?? 'unknown'}`);
  }
  validateNode('RawStmt', raw);
}

/** Raised when restricted mode refuses a statement. */
export class QueryValidationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'QueryValidationError';
  }
}

/** The statement as restricted mode sends it, once it has passed validation. */
async function checked(query: string): Promise<string> {
  await validateQuery(query);
  return `${SQL_COMMENT_PREFIX} ${query}`;
}

async function validateQuery(query: string): Promise<void> {
  let stmts: readonly RawStmtJson[];
  try {
    ({ stmts } = await parseSql(query));
  } catch (error) {
    if (error instanceof SqlParseError) {
      throw new QueryValidationError('Failed to parse SQL statement', { cause: error });
    }
    throw error;
  }
  try {
    for (const stmt of stmts) {
      validateStatement(stmt);
    }
  } catch (error) {
    throw new QueryValidationError(`Error validating query: ${errorMessage(error)}`, {
      cause: error,
    });
  }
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
    const options: QueryOptions = cleanup === undefined ? {} : { cleanup: await checked(cleanup) };
    const prefixed = await checked(query);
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
