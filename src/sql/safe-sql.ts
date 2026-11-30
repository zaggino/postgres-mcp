import { errorMessage } from '../errors.ts';
import type { JsonObject } from '../json.ts';
import { isJsonObject } from '../json.ts';
import { ALLOWED_EXTENSIONS, ALLOWED_FUNCTIONS, ALLOWED_NODE_TYPES, ALLOWED_STMT_TYPES } from './allowlists.ts';
import * as cell from './cells.ts';
import { parseIndexStmt } from './index-definition.ts';
import type { Identifier } from './literal.ts';
import { paramSqlToQuery } from './literal.ts';
import type { AstValue, RawStmtJson } from './pg-ast.ts';
import { asWrappedNode, classifyField, classifyValue, parseSql, SqlParseError } from './pg-ast.ts';
import type { DbConnPool, QueryOptions, ResultSet, Row, SqlExecutor, Table, TableOptions } from './sql-driver.ts';
import { QueryTimeoutError } from './sql-driver.ts';

const STMT_NOT_ALLOWED =
  'Only SELECT, ANALYZE, VACUUM, EXPLAIN, SHOW and other read-only statements are allowed. Received';
const SQL_COMMENT_PREFIX = '/* postgres-mcp */';
/** The operator names libpg-query puts in `A_Expr.name` for BETWEEN; they are keywords, not operators. */
const BETWEEN_NAMES: ReadonlySet<string> = new Set([
  'BETWEEN',
  'NOT BETWEEN',
  'BETWEEN SYMMETRIC',
  'NOT BETWEEN SYMMETRIC',
]);
/** Operators Postgres looks up by name without the query naming one (simple CASE, JOIN USING, IN (subquery), DISTINCT). */
const IMPLICIT_OPERATORS = ['=', '<>', '<', '>', '<=', '>='];

/**
 * Finds functions and operators outside `pg_catalog` that share a name with one the call uses, in a schema the session
 * searches; the names bound as arrays. Every operator is `pg_catalog`-qualified because it runs on the untrusted path.
 * Extension members (`pg_depend.deptype = 'e'`) are trusted.
 */
const SHADOW_QUERY = `SELECT 'function' AS kind, n.nspname AS schema, p.proname AS name
FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) p.pronamespace
WHERE p.proname OPERATOR(pg_catalog.=) ANY ({}::pg_catalog.name[])
  AND n.nspname OPERATOR(pg_catalog.<>) 'pg_catalog'
  AND n.nspname OPERATOR(pg_catalog.=) ANY (pg_catalog.current_schemas(false))
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_depend d WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid OPERATOR(pg_catalog.=) p.oid AND d.deptype OPERATOR(pg_catalog.=) 'e')
UNION ALL
SELECT 'operator', n.nspname, o.oprname
FROM pg_catalog.pg_operator o JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) o.oprnamespace
WHERE o.oprname OPERATOR(pg_catalog.=) ANY ({}::pg_catalog.name[])
  AND n.nspname OPERATOR(pg_catalog.<>) 'pg_catalog'
  AND n.nspname OPERATOR(pg_catalog.=) ANY (pg_catalog.current_schemas(false))
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_depend d WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_operator'::pg_catalog.regclass AND d.objid OPERATOR(pg_catalog.=) o.oid AND d.deptype OPERATOR(pg_catalog.=) 'e')`;

/** The unqualified function and operator names a validated query uses. */
interface UsedNames {
  functions: Set<string>;
  operators: Set<string>;
}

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
export async function queryRows(executor: SqlExecutor, query: string, options?: QueryOptions): Promise<Row[]> {
  return (await executor.executeResultSet(query, null, false, options)).rows;
}

/**
 * The parts of a function or operator name (a list of String nodes), exactly as the parser produced them: it has
 * already folded unquoted identifiers, so a quoted part such as `"LOWER"` or `"pg_catalog.lower"` stays distinct.
 */
function nameParts(list: unknown, what: string): string[] {
  if (!Array.isArray(list)) {
    return [];
  }
  return list.map((part) => {
    const node = asWrappedNode(part);
    if (node?.type !== 'String') {
      throw new Error(`${what} name part is not a string`);
    }
    return typeof node.fields.sval === 'string' ? node.fields.sval : '';
  });
}

/** The bare name of an unqualified or `pg_catalog`-qualified name, and whether it was unqualified; else undefined. */
function catalogName(parts: readonly string[]): { name: string; unqualified: boolean } | undefined {
  const [first, second] = parts;
  if (parts.length === 1 && first !== undefined) {
    return { name: first, unqualified: true };
  }
  if (parts.length === 2 && first === 'pg_catalog' && second !== undefined) {
    return { name: second, unqualified: false };
  }
  return undefined;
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
function checkHypotheticalIndexDefinition(args: unknown, names: UsedNames): void {
  const list: readonly unknown[] = Array.isArray(args) ? args : [];
  const definition = list.length === 1 ? constantStringArgument(list[0]) : undefined;
  if (definition === undefined) {
    throw new Error('hypopg_create_index takes one constant CREATE INDEX');
  }
  const { elements, including, whereClause } = parseIndexStmt(definition);
  for (const element of [...elements, ...including]) {
    validateValue(classifyValue(element.expr), names);
  }
  validateValue(classifyValue(whereClause), names);
}

function checkFunctionCall(fields: JsonObject, names: UsedNames): void {
  const parts = nameParts(fields.funcname, 'Function');
  const resolved = catalogName(parts);
  if (!(resolved && ALLOWED_FUNCTIONS.has(resolved.name))) {
    throw new Error(`Function ${parts.join('.')} is not allowed`);
  }
  if (resolved.unqualified) {
    names.functions.add(resolved.name);
  }
  if (resolved.name === 'hypopg_create_index') {
    checkHypotheticalIndexDefinition(fields.args, names);
  }
}

/**
 * Only `pg_catalog` may qualify an operator, since the allowlists know functions by name and say nothing about
 * operators; an unqualified name is recorded so the call can be refused when a schema on the search path shadows it.
 */
function checkOperatorName(list: unknown, names: UsedNames): void {
  const parts = nameParts(list, 'Operator');
  if (parts.length === 0) {
    return;
  }
  const resolved = catalogName(parts);
  if (!resolved) {
    throw new Error(`Operator ${parts.join('.')} is not allowed`);
  }
  if (resolved.unqualified && !BETWEEN_NAMES.has(resolved.name)) {
    names.operators.add(resolved.name);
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

function checkNodeRules(type: string, fields: JsonObject, names: UsedNames): void {
  switch (type) {
    case 'A_Expr': {
      checkLikePattern(fields);
      checkOperatorName(fields.name, names);
      break;
    }
    case 'SubLink': {
      checkOperatorName(fields.operName, names);
      break;
    }
    case 'SortBy': {
      checkOperatorName(fields.useOp, names);
      break;
    }
    case 'FuncCall': {
      checkFunctionCall(fields, names);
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

function validateNode(type: string, fields: JsonObject, names: UsedNames): void {
  // pglast models a List as a plain tuple, so it is traversed, not allowlisted.
  if (type !== 'List') {
    if (!ALLOWED_NODE_TYPES.has(type)) {
      throw new Error(`Node type ${type} is not allowed`);
    }
    checkNodeRules(type, fields, names);
  }
  for (const [name, value] of Object.entries(fields)) {
    validateValue(classifyField(type, name, value), names);
  }
}

/**
 * Validates a classified parse-tree value at any depth. A bare struct of
 * unknown type is rejected, never skipped.
 */
function validateValue(classified: AstValue, names: UsedNames): void {
  if (classified.kind === 'list') {
    for (const item of classified.items) {
      validateValue(item, names);
    }
  } else if (classified.kind === 'node') {
    validateNode(classified.node.type, classified.node.fields, names);
  } else if (classified.kind === 'struct') {
    throw new Error('Unrecognised structure in parse tree');
  }
}

function validateStatement(raw: RawStmtJson, names: UsedNames): void {
  const inner = asWrappedNode(raw.stmt);
  if (!(inner && ALLOWED_STMT_TYPES.has(inner.type))) {
    throw new Error(`${STMT_NOT_ALLOWED} statement type: ${inner?.type ?? 'unknown'}`);
  }
  validateNode('RawStmt', raw, names);
}

/** Raised when restricted mode refuses a statement. */
export class QueryValidationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'QueryValidationError';
  }
}

/** The statement as restricted mode sends it, once it has passed validation; `names` collects what it uses. */
async function checked(query: string, names: UsedNames): Promise<string> {
  await validateQuery(query, names);
  return `${SQL_COMMENT_PREFIX} ${query}`;
}

async function validateQuery(query: string, names: UsedNames): Promise<void> {
  let stmts: readonly RawStmtJson[];
  try {
    ({ stmts } = await parseSql(query));
  } catch (error) {
    if (error instanceof SqlParseError) {
      throw new QueryValidationError('Failed to parse SQL statement', { cause: error });
    }
    throw error;
  }
  if (stmts.length === 0) {
    throw new QueryValidationError('No SQL statement to run');
  }
  try {
    for (const stmt of stmts) {
      validateStatement(stmt, names);
    }
  } catch (error) {
    throw new QueryValidationError(`Error validating query: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

/** Refuses the call when the shadow query found a function or operator that could replace one the call uses. */
function refuseShadowing(rows: Row[]): void {
  if (rows.length > 0) {
    // A set: one clause per name, not one per overload.
    const found = new Set(
      rows.map(
        (row) =>
          `${cell.text(row, 'kind')} ${cell.text(row, 'schema')}.${cell.text(row, 'name')} outside pg_catalog shadows a name this query uses`
      )
    );
    throw new QueryValidationError(`Error validating query: ${[...found].join('; ')}`);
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
    const names: UsedNames = { functions: new Set(), operators: new Set(IMPLICIT_OPERATORS) };
    const checkedCleanup = cleanup === undefined ? undefined : await checked(cleanup, names);
    const prefixed = await checked(query, names);
    const options: QueryOptions = {
      restrictedSession: true,
      precheck: {
        query: SafeSqlDriver.paramSqlToQuery(SHADOW_QUERY, [[...names.functions], [...names.operators]]),
        check: refuseShadowing,
      },
      ...(checkedCleanup === undefined ? {} : { cleanup: checkedCleanup }),
    };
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
