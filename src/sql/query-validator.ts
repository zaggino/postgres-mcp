import { errorMessage } from '../errors.ts';
import type { JsonObject } from '../json.ts';
import { isJsonObject } from '../json.ts';
import { ALLOWED_FUNCTIONS, ALLOWED_NODE_TYPES, ALLOWED_STMT_TYPES } from './allowlists.ts';
import { parseIndexStmt } from './index-definition.ts';
import type { AstValue, RawStmtJson } from './pg-ast.ts';
import { asWrappedNode, classifyField, classifyValue, parseSql, SqlParseError } from './pg-ast.ts';
import { CallRefusedError } from './sql-driver.ts';

const STMT_NOT_ALLOWED = 'Only SELECT, ANALYZE, EXPLAIN, SHOW and other read-only statements are allowed. Received';
const HYPOPG_CREATE_INDEX = 'hypopg_create_index';
/** Functions whose arguments the walk checks at the call, so they may only be called with call syntax. */
const FUNCTIONS_WITH_ARGUMENT_CHECKS: ReadonlySet<string> = new Set([HYPOPG_CREATE_INDEX]);

/** Raised when restricted mode refuses a statement. */
export class QueryValidationError extends CallRefusedError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'QueryValidationError';
  }
}

/** The refusal for a statement that failed validation, with what was wrong. */
export function validationError(detail: string, options?: { cause?: unknown }): QueryValidationError {
  return new QueryValidationError(`Error validating query: ${detail}`, options);
}

/** The unqualified function, operator and attribute names the validated statements use, for the precheck. */
export interface UsedNames {
  readonly functions: ReadonlySet<string>;
  readonly operators: ReadonlySet<string>;
  /** Attribute names off the function allowlist, which Postgres may run as a call to a function of that name. */
  readonly unlistedAttributes: ReadonlySet<string>;
  /**
   * The bare names a cast can target: type names, and function and attribute names, since Postgres runs `t(x)` and
   * `(x).t` as `x::t` when no function answers.
   */
  readonly types: ReadonlySet<string>;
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
    if (node?.type !== 'String' || typeof node.fields.sval !== 'string') {
      throw new Error(`${what} name part is not a string`);
    }
    return node.fields.sval;
  });
}

/** The text of each String node in a list, skipping the others (`A_Star`, subscripts). */
function stringParts(list: unknown): string[] {
  if (!Array.isArray(list)) {
    return [];
  }
  return list.flatMap((part) => {
    const node = asWrappedNode(part);
    return node?.type === 'String' && typeof node.fields.sval === 'string' ? [node.fields.sval] : [];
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

function checkExplain(fields: JsonObject): void {
  const options = Array.isArray(fields.options) ? fields.options : [];
  for (const option of options) {
    const node = asWrappedNode(option);
    if (node?.type === 'DefElem' && node.fields.defname === 'analyze') {
      throw new Error('EXPLAIN ANALYZE is not supported');
    }
  }
}

/**
 * Validates statements against the restricted-mode allowlists and collects the names the precheck
 * (`shadowPrecheck`) looks up: unqualified function and operator names, which a schema on the search path could
 * replace, attribute names off the allowlist, which could call a function the allowlist does not permit, and the
 * names a cast could target, whose types could run a domain CHECK or cast function.
 */
export class QueryValidator {
  readonly #functions = new Set<string>();
  readonly #operators = new Set<string>();
  readonly #unlistedAttributes = new Set<string>();
  readonly #types = new Set<string>();

  /** The names collected from every statement validated so far. */
  get names(): UsedNames {
    return {
      functions: this.#functions,
      operators: this.#operators,
      unlistedAttributes: this.#unlistedAttributes,
      types: this.#types,
    };
  }

  /** Parses the query and walks it; throws a QueryValidationError when restricted mode refuses it. */
  async validate(query: string): Promise<void> {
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
        this.#validateStatement(stmt);
      }
    } catch (error) {
      throw validationError(errorMessage(error), { cause: error });
    }
  }

  /**
   * hypopg_create_index takes its CREATE INDEX as a string, which the walk would otherwise pass as an opaque constant:
   * it must be one constant CREATE INDEX on a table (see parseIndexStmt), and the expressions of its elements and
   * INCLUDE columns and its predicate pass the same allowlists as the statement around it.
   */
  #checkHypotheticalIndexDefinition(args: unknown): void {
    const list: readonly unknown[] = Array.isArray(args) ? args : [];
    const definition = list.length === 1 ? constantStringArgument(list[0]) : undefined;
    if (definition === undefined) {
      throw new Error('hypopg_create_index takes one constant CREATE INDEX');
    }
    const { elements, including, whereClause } = parseIndexStmt(definition);
    for (const element of [...elements, ...including]) {
      this.#validateValue(classifyValue(element.expr));
    }
    this.#validateValue(classifyValue(whereClause));
  }

  #checkFunctionCall(fields: JsonObject): void {
    const parts = nameParts(fields.funcname, 'Function');
    const resolved = catalogName(parts);
    if (!(resolved && ALLOWED_FUNCTIONS.has(resolved.name))) {
      throw new Error(`Function ${parts.join('.')} is not allowed`);
    }
    if (resolved.unqualified) {
      this.#functions.add(resolved.name);
    }
    this.#types.add(resolved.name);
    if (resolved.name === HYPOPG_CREATE_INDEX) {
      this.#checkHypotheticalIndexDefinition(fields.args);
    }
  }

  /**
   * Only `pg_catalog` may qualify an operator, since the allowlists know functions by name and say nothing about
   * operators; an unqualified name is recorded so the call can be refused when a schema on the search path shadows it.
   */
  #checkOperatorName(list: unknown): void {
    const parts = nameParts(list, 'Operator');
    if (parts.length === 0) {
      return;
    }
    const resolved = catalogName(parts);
    if (!resolved) {
      throw new Error(`Operator ${parts.join('.')} is not allowed`);
    }
    if (resolved.unqualified) {
      this.#operators.add(resolved.name);
    }
  }

  /**
   * Postgres runs `t.f` and `(t).f` as `f(t)` when `f` is not a column of `t`, so the trailing names of a column
   * reference or indirection may be function calls. They are recorded for the shadow check, and those off the
   * allowlist also for the precheck that refuses a name a function off the allowlist could answer to; they are never
   * rejected here, because the parser cannot tell a column from a function and a column is the common case.
   */
  #recordAttributeNames(list: unknown): void {
    const names = stringParts(list);
    // Postgres runs `(x).f` as `f(x)` for any one-argument function, which would skip the argument check that runs
    // only for a FuncCall.
    const checked = names.find((name) => FUNCTIONS_WITH_ARGUMENT_CHECKS.has(name));
    if (checked !== undefined) {
      throw new Error(`${checked} must be called as a function`);
    }
    for (const name of names) {
      this.#functions.add(name);
      this.#types.add(name);
      if (!ALLOWED_FUNCTIONS.has(name)) {
        this.#unlistedAttributes.add(name);
      }
    }
  }

  /**
   * A cast to a type outside `pg_catalog` can run a domain CHECK or a cast function, so a type may be qualified only
   * with `pg_catalog`; every name is recorded for the precheck, which refuses a type whose cast runs such code.
   */
  #checkTypeName(list: unknown): void {
    const parts = nameParts(list, 'Type');
    const resolved = catalogName(parts);
    if (!resolved) {
      throw new Error(`Type ${parts.join('.')} is not allowed`);
    }
    this.#types.add(resolved.name);
  }

  /** A TABLESAMPLE method resolves through the search path to a handler function, so it is checked as a function name. */
  #checkTableSampleMethod(list: unknown): void {
    const parts = nameParts(list, 'TABLESAMPLE method');
    const resolved = catalogName(parts);
    if (!resolved) {
      throw new Error(`TABLESAMPLE method ${parts.join('.')} is not allowed`);
    }
    if (resolved.unqualified) {
      this.#functions.add(resolved.name);
    }
  }

  #checkNodeRules(type: string, fields: JsonObject): void {
    switch (type) {
      case 'TypeName': {
        this.#checkTypeName(fields.names);
        break;
      }
      case 'RangeTableSample': {
        this.#checkTableSampleMethod(fields.method);
        break;
      }
      case 'A_Expr': {
        checkLikePattern(fields);
        this.#checkOperatorName(fields.name);
        break;
      }
      case 'SubLink': {
        this.#checkOperatorName(fields.operName);
        break;
      }
      case 'SortBy': {
        this.#checkOperatorName(fields.useOp);
        break;
      }
      case 'FuncCall': {
        this.#checkFunctionCall(fields);
        break;
      }
      case 'ColumnRef': {
        const refFields: readonly unknown[] = Array.isArray(fields.fields) ? fields.fields : [];
        this.#recordAttributeNames(refFields.length >= 2 ? refFields.slice(-1) : []);
        break;
      }
      case 'A_Indirection': {
        this.#recordAttributeNames(fields.indirection);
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
      case 'VacuumStmt': {
        // ANALYZE runs in a read-only transaction; VACUUM cannot run inside any transaction block.
        if (fields.is_vacuumcmd === true) {
          throw new Error('VACUUM cannot run in restricted mode; ANALYZE can');
        }
        break;
      }
      default: {
        break;
      }
    }
  }

  #validateNode(type: string, fields: JsonObject): void {
    // pglast models a List as a plain tuple, so it is traversed, not allowlisted.
    if (type !== 'List') {
      if (!ALLOWED_NODE_TYPES.has(type)) {
        throw new Error(`Node type ${type} is not allowed`);
      }
      this.#checkNodeRules(type, fields);
    }
    for (const [name, value] of Object.entries(fields)) {
      this.#validateValue(classifyField(type, name, value));
    }
  }

  /**
   * Validates a classified parse-tree value at any depth. A bare struct of
   * unknown type is rejected, never skipped.
   */
  #validateValue(classified: AstValue): void {
    if (classified.kind === 'list') {
      for (const item of classified.items) {
        this.#validateValue(item);
      }
    } else if (classified.kind === 'node') {
      this.#validateNode(classified.node.type, classified.node.fields);
    } else if (classified.kind === 'struct') {
      throw new Error('Unrecognised structure in parse tree');
    }
  }

  #validateStatement(raw: RawStmtJson): void {
    const inner = asWrappedNode(raw.stmt);
    if (!(inner && ALLOWED_STMT_TYPES.has(inner.type))) {
      throw new Error(`${STMT_NOT_ALLOWED} statement type: ${inner?.type ?? 'unknown'}`);
    }
    this.#validateNode('RawStmt', raw);
  }
}
