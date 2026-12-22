import { errorMessage } from '../errors.ts';
import { ALLOWED_FUNCTIONS, ALLOWED_NODE_TYPES, ALLOWED_STMT_TYPES } from './allowlists.ts';
import { parseIndexStmt } from './index-stmt.ts';
import type { AstValue, RawStmtJson } from './pg-ast.ts';
import { AstNode, classifyField, classifyValue, parseSql, SqlParseError } from './pg-ast.ts';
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

/** The node a list item is, or undefined. */
function itemNode(item: AstValue | undefined): AstNode | undefined {
  return item?.kind === 'node' ? item.node : undefined;
}

/**
 * The parts of a function or operator name (a list of String nodes), exactly as the parser produced them: it has
 * already folded unquoted identifiers, so a quoted part such as `"LOWER"` or `"pg_catalog.lower"` stays distinct.
 * Reads every item, because `AstNode.strings` would drop a part that is not a String and let the rest of the name pass.
 */
function nameParts(node: AstNode, field: string, what: string): string[] {
  return node.items(field).map((item) => {
    const part = itemNode(item);
    const text = part?.is('String') ? part.string('sval') : undefined;
    if (text === undefined) {
      throw new Error(`${what} name part is not a string`);
    }
    return text;
  });
}

/** The text of each String node in a list, skipping the others (`A_Star`, subscripts). */
function stringParts(items: readonly AstValue[]): string[] {
  return items.flatMap((item) => {
    const part = itemNode(item);
    const text = part?.is('String') ? part.string('sval') : undefined;
    return text === undefined ? [] : [text];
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

/** A name only `pg_catalog` may qualify, resolved, with its text as written; throws `<what> a.b is not allowed` otherwise. */
function requireCatalogName(
  node: AstNode,
  field: string,
  what: string
): { name: string; unqualified: boolean; text: string } {
  const parts = nameParts(node, field, what);
  const text = parts.join('.');
  const resolved = catalogName(parts);
  if (!resolved) {
    throw new Error(`${what} ${text} is not allowed`);
  }
  return { ...resolved, text };
}

/** The text of a string constant, or undefined when the node is not one. */
function stringConstant(node: AstNode | undefined): string | undefined {
  return node?.is('A_Const') ? node.node('sval')?.string('sval') : undefined;
}

function checkLikePattern(expr: AstNode): void {
  const kind = expr.string('kind');
  if ((kind === 'AEXPR_LIKE' || kind === 'AEXPR_ILIKE') && stringConstant(expr.node('rexpr')) === undefined) {
    throw new Error('LIKE pattern must be a constant string');
  }
}

/** The string constant a call argument is, also when passed by name (`sql_order => '...'`), or undefined. */
function constantStringArgument(arg: AstNode | undefined): string | undefined {
  return stringConstant(arg?.is('NamedArgExpr') ? arg.node('arg') : arg);
}

function checkExplain(explain: AstNode): void {
  for (const item of explain.items('options')) {
    const option = itemNode(item);
    if (option?.is('DefElem') && option.string('defname') === 'analyze') {
      throw new Error('EXPLAIN ANALYZE is not supported');
    }
  }
}

/**
 * Validates statements against the restricted-mode allowlists and collects the names the precheck
 * (`shadowPrecheck`) looks up: unqualified function and operator names, which a schema on the search path could
 * replace, attribute names off the allowlist, which could call a function the allowlist does not permit, and the
 * names a cast could target, whose types could be the target of a cast function.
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
  #checkHypotheticalIndexDefinition(call: AstNode): void {
    const args = call.items('args');
    const definition = args.length === 1 ? constantStringArgument(itemNode(args[0])) : undefined;
    if (definition === undefined) {
      throw new Error('hypopg_create_index takes one constant CREATE INDEX');
    }
    const { elements, including, whereClause } = parseIndexStmt(definition);
    for (const element of [...elements, ...including]) {
      this.#validateValue(classifyValue(element.expr));
    }
    this.#validateValue(classifyValue(whereClause));
  }

  #checkFunctionCall(call: AstNode): void {
    const resolved = requireCatalogName(call, 'funcname', 'Function');
    if (!ALLOWED_FUNCTIONS.has(resolved.name)) {
      throw new Error(`Function ${resolved.text} is not allowed`);
    }
    this.#recordCallable(resolved.name, resolved.unqualified);
    if (resolved.name === HYPOPG_CREATE_INDEX) {
      this.#checkHypotheticalIndexDefinition(call);
    }
  }

  /**
   * Only `pg_catalog` may qualify an operator, since the allowlists know functions by name and say nothing about
   * operators; an unqualified name is recorded so the call can be refused when a schema on the search path shadows it.
   */
  #checkOperatorName(node: AstNode, field: string): void {
    if (node.items(field).length === 0) {
      return;
    }
    const resolved = requireCatalogName(node, field, 'Operator');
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
  #recordAttributeNames(items: readonly AstValue[]): void {
    const names = stringParts(items);
    // Postgres runs `(x).f` as `f(x)` for any one-argument function, which would skip the argument check that runs
    // only for a FuncCall.
    const checked = names.find((name) => FUNCTIONS_WITH_ARGUMENT_CHECKS.has(name));
    if (checked !== undefined) {
      throw new Error(`${checked} must be called as a function`);
    }
    for (const name of names) {
      this.#recordCallable(name, true);
      if (!ALLOWED_FUNCTIONS.has(name)) {
        this.#unlistedAttributes.add(name);
      }
    }
  }

  /**
   * A name the call could run as a function is also a type it could cast to, since Postgres runs `t(x)` and `(x).t` as
   * casts when no function answers; only an unqualified name can be shadowed.
   */
  #recordCallable(name: string, unqualified: boolean): void {
    if (unqualified) {
      this.#functions.add(name);
    }
    this.#types.add(name);
  }

  /**
   * A type outside `pg_catalog` can be the target of a cast function, so a type may be qualified only with
   * `pg_catalog`; every name is recorded for the precheck, which refuses a type a cast function no trusted owner owns
   * can target. Domain CHECKs are checked whatever the SQL names.
   */
  #checkTypeName(typeName: AstNode): void {
    this.#types.add(requireCatalogName(typeName, 'names', 'Type').name);
  }

  /** A TABLESAMPLE method resolves through the search path to a handler function, so it is checked as a function name. */
  #checkTableSampleMethod(sample: AstNode): void {
    const resolved = requireCatalogName(sample, 'method', 'TABLESAMPLE method');
    if (resolved.unqualified) {
      this.#functions.add(resolved.name);
    }
  }

  #checkNodeRules(node: AstNode): void {
    switch (node.type) {
      case 'TypeName': {
        this.#checkTypeName(node);
        break;
      }
      case 'RangeTableSample': {
        this.#checkTableSampleMethod(node);
        break;
      }
      case 'A_Expr': {
        checkLikePattern(node);
        this.#checkOperatorName(node, 'name');
        break;
      }
      case 'SubLink': {
        this.#checkOperatorName(node, 'operName');
        break;
      }
      case 'SortBy': {
        this.#checkOperatorName(node, 'useOp');
        break;
      }
      case 'FuncCall': {
        this.#checkFunctionCall(node);
        break;
      }
      case 'ColumnRef': {
        const parts = node.items('fields');
        this.#recordAttributeNames(parts.length >= 2 ? parts.slice(-1) : []);
        break;
      }
      case 'A_Indirection': {
        this.#recordAttributeNames(node.items('indirection'));
        break;
      }
      case 'SelectStmt': {
        if (node.items('lockingClause').length > 0) {
          throw new Error('Locking clause on select is prohibited');
        }
        break;
      }
      case 'ExplainStmt': {
        checkExplain(node);
        break;
      }
      case 'VacuumStmt': {
        // ANALYZE runs in a read-only transaction; VACUUM cannot run inside any transaction block.
        if (node.fields.is_vacuumcmd === true) {
          throw new Error('VACUUM cannot run in restricted mode; ANALYZE can');
        }
        break;
      }
      default: {
        break;
      }
    }
  }

  #validateNode(node: AstNode): void {
    const { fields, type } = node;
    // pglast models a List as a plain tuple, so it is traversed, not allowlisted.
    if (type !== 'List') {
      if (!ALLOWED_NODE_TYPES.has(type)) {
        throw new Error(`Node type ${type} is not allowed`);
      }
      this.#checkNodeRules(node);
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
      this.#validateNode(classified.node);
    } else if (classified.kind === 'struct') {
      throw new Error('Unrecognised structure in parse tree');
    }
  }

  #validateStatement(raw: RawStmtJson): void {
    const inner = AstNode.from(raw.stmt);
    if (!(inner && ALLOWED_STMT_TYPES.has(inner.type))) {
      throw new Error(`${STMT_NOT_ALLOWED} statement type: ${inner?.type ?? 'unknown'}`);
    }
    this.#validateNode(new AstNode('RawStmt', raw));
  }
}
