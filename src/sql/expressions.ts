import type { JsonObject } from '../json.ts';
import type { AstNode } from './pg-ast.ts';

/** A type: its name, or the element type's name for an array. */
export interface SqlType {
  readonly type: string;
  readonly isArray: boolean;
}

/** The functions whose results are values like one argument's, by the position of that argument. */
const COLUMN_ARGUMENTS: ReadonlyMap<string, number> = new Map([
  ['min', 0],
  ['max', 0],
  ['date_trunc', 1],
  // `x AT TIME ZONE zone`
  ['timezone', 1],
]);

/**
 * The built-in functions with one result type whatever their arguments. `age` is apart: `age(xid)` is an integer.
 */
const RESULT_TYPES: ReadonlyMap<string, string> = new Map([
  ['date', 'date'],
  ['make_date', 'date'],
  ['to_date', 'date'],
  ['now', 'timestamptz'],
  ['transaction_timestamp', 'timestamptz'],
  ['statement_timestamp', 'timestamptz'],
  ['clock_timestamp', 'timestamptz'],
  ['to_timestamp', 'timestamptz'],
  ['make_timestamp', 'timestamp'],
  ['make_timestamptz', 'timestamptz'],
  ['make_interval', 'interval'],
]);

/** The types of the date and time keywords, by `SQLValueFunction.op`. */
const KEYWORD_TYPES: ReadonlyMap<string, string> = new Map([
  ['SVFOP_CURRENT_DATE', 'date'],
  ['SVFOP_CURRENT_TIME', 'timetz'],
  ['SVFOP_CURRENT_TIME_N', 'timetz'],
  ['SVFOP_CURRENT_TIMESTAMP', 'timestamptz'],
  ['SVFOP_CURRENT_TIMESTAMP_N', 'timestamptz'],
  ['SVFOP_LOCALTIME', 'time'],
  ['SVFOP_LOCALTIME_N', 'time'],
  ['SVFOP_LOCALTIMESTAMP', 'timestamp'],
  ['SVFOP_LOCALTIMESTAMP_N', 'timestamp'],
]);

/** The type a TypeCast names. */
export function castOf(node: AstNode): SqlType | undefined {
  const typeName = node.node('typeName');
  const element = typeName?.strings('names').at(-1);
  if (!typeName || element === undefined) {
    return undefined;
  }
  return { type: element, isArray: typeName.nodes('arrayBounds').length > 0 };
}

/** The last part of a function or type name that is unqualified or in `pg_catalog`. */
export function builtInNameOf(names: readonly string[]): string | undefined {
  return names.length === 1 || names[0] === 'pg_catalog' ? names.at(-1) : undefined;
}

/** `builtInNameOf` the function a FuncCall names. */
export function builtInName(call: AstNode): string | undefined {
  return builtInNameOf(call.strings('funcname'));
}

/** The values a CASE, COALESCE, GREATEST or LEAST chooses from; undefined for any other node. */
export function resultsOf(node: AstNode): readonly AstNode[] | undefined {
  if (node.is('CaseExpr')) {
    const results = [...node.nodes('args').map((when) => when.node('result')), node.node('defresult')];
    return results.filter((result) => result !== undefined);
  }
  return node.is('CoalesceExpr') || node.is('MinMaxExpr') ? node.nodes('args') : undefined;
}

function scalar(type: string | undefined): SqlType | undefined {
  return type === undefined ? undefined : { type, isArray: false };
}

function callType(call: AstNode): SqlType | undefined {
  const name = builtInName(call) ?? '';
  const args = call.nodes('args');
  if (name === 'age') {
    return args.length === 2 ? scalar('interval') : undefined;
  }
  if (name === 'date_trunc') {
    // A date is truncated as a timestamptz.
    return promotedType(args[1], 'timestamptz');
  }
  return scalar(RESULT_TYPES.get(name));
}

/** The type of an expression, with a date promoted to `dateBecomes`. */
function promotedType(node: AstNode | undefined, dateBecomes: 'timestamp' | 'timestamptz'): SqlType | undefined {
  const type = typeOf(node);
  return type?.type === 'date' && !type.isArray ? scalar(dateBecomes) : type;
}

/** The operand an interval or a bare parameter is added to or subtracted from, which the result is like. */
function shiftedOperand(node: AstNode): AstNode | undefined {
  const operator = node.strings('name').at(-1);
  if (node.string('kind') !== 'AEXPR_OP' || (operator !== '+' && operator !== '-')) {
    return undefined;
  }
  const left = node.node('lexpr');
  const right = node.node('rexpr');
  if (isInterval(right)) {
    return left;
  }
  if (isInterval(left)) {
    return right;
  }
  if (right?.is('ParamRef')) {
    return left;
  }
  // What is subtracted from a parameter leaves a difference, which is like neither.
  return operator === '+' && left?.is('ParamRef') ? right : undefined;
}

/** Whether a node multiplies or divides an interval, which gives an interval. */
function scalesInterval(node: AstNode): boolean {
  const operator = node.strings('name').at(-1);
  if (node.string('kind') !== 'AEXPR_OP' || (operator !== '*' && operator !== '/')) {
    return false;
  }
  // An interval can be either factor, but only the dividend.
  return isInterval(node.node('lexpr')) || (operator === '*' && isInterval(node.node('rexpr')));
}

/**
 * The type of an arithmetic operator: `+` and `-` give the type of the shifted side, a date becoming a timestamp when
 * an interval shifts it, and `*` and `/` over an interval give an interval.
 */
function arithmeticType(node: AstNode): SqlType | undefined {
  if (scalesInterval(node)) {
    return scalar('interval');
  }
  const shifted = shiftedOperand(node);
  const byInterval = isInterval(node.node('lexpr')) || isInterval(node.node('rexpr'));
  return byInterval ? promotedType(shifted, 'timestamp') : typeOf(shifted);
}

/** The operators that compare, whose result is a boolean. */
const COMPARISON_OPERATORS: ReadonlySet<string> = new Set(['=', '<>', '<', '>', '<=', '>=']);

/** The type of an operator, IN, LIKE, BETWEEN, DISTINCT, ANY, ALL or NULLIF. */
function operatorType(node: AstNode): SqlType | undefined {
  const kind = node.string('kind');
  if (kind === 'AEXPR_NULLIF') {
    return typeOf(node.node('lexpr'));
  }
  const compares = kind !== 'AEXPR_OP' || COMPARISON_OPERATORS.has(node.strings('name').at(-1) ?? '');
  return compares ? scalar('bool') : arithmeticType(node);
}

/** Whether a node is a condition other than an A_Expr. */
function isCondition(node: AstNode): boolean {
  return (
    node.is('BoolExpr') ||
    node.is('NullTest') ||
    node.is('BooleanTest') ||
    (node.is('SubLink') && node.string('subLinkType') === 'EXISTS_SUBLINK')
  );
}

function typeBySyntax(node: AstNode): SqlType | undefined {
  if (node.is('TypeCast')) {
    return castOf(node);
  }
  if (node.is('SQLValueFunction')) {
    return scalar(KEYWORD_TYPES.get(node.string('op') ?? ''));
  }
  if (node.is('FuncCall')) {
    return callType(node);
  }
  if (node.is('A_Expr')) {
    return operatorType(node);
  }
  if (isCondition(node)) {
    return scalar('bool');
  }
  return node.is('CollateClause') ? typeOf(node.node('arg')) : undefined;
}

/**
 * Types by `AstNode.fields`, the object every `AstNode` of one parse-tree node shares. An operator asks for the types
 * of its operands more than once, so without this a nested expression takes exponential time.
 */
const TYPES = new WeakMap<JsonObject, SqlType | undefined>();

/** The type of an expression, when its syntax says it. */
export function typeOf(node: AstNode | undefined): SqlType | undefined {
  if (node === undefined) {
    return undefined;
  }
  if (!TYPES.has(node.fields)) {
    TYPES.set(node.fields, typeBySyntax(node));
  }
  return TYPES.get(node.fields);
}

/** The name of an expression's type, undefined for an array or when its syntax does not say it. */
export function scalarTypeOf(node: AstNode | undefined): string | undefined {
  const type = typeOf(node);
  return type?.isArray === false ? type.type : undefined;
}

export function isInterval(node: AstNode | undefined): boolean {
  return scalarTypeOf(node) === 'interval';
}

/** Whether a node is the constant NULL, which has no type of its own. */
export function isNull(node: AstNode): boolean {
  return node.is('A_Const') && node.fields.isnull === true;
}

/**
 * The column whose values an expression has: a column itself, also under COLLATE, the one under a function of
 * `COLUMN_ARGUMENTS`, that of the first operand of NULLIF, that of the first result of a CASE, COALESCE, GREATEST or
 * LEAST that has one, or the one an interval or a bare parameter is added to or subtracted from.
 */
export function columnIn(operand: AstNode | undefined): AstNode | undefined {
  if (operand === undefined) {
    return undefined;
  }
  if (operand.is('ColumnRef')) {
    return operand;
  }
  if (operand.is('CollateClause')) {
    return columnIn(operand.node('arg'));
  }
  if (operand.is('FuncCall')) {
    const position = COLUMN_ARGUMENTS.get(builtInName(operand) ?? '');
    return position === undefined ? undefined : columnIn(operand.nodes('args')[position]);
  }
  if (operand.is('A_Expr')) {
    return columnIn(operand.string('kind') === 'AEXPR_NULLIF' ? operand.node('lexpr') : shiftedOperand(operand));
  }
  for (const result of resultsOf(operand) ?? []) {
    const column = columnIn(result);
    if (column) {
      return column;
    }
  }
  return undefined;
}
