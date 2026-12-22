import type { AstNode } from './pg-ast.ts';

/** A cast as written: the type it names, an array type ending in `[]`. `literal` marks the typed-literal form. */
export interface Cast {
  readonly type: string;
  readonly literal: boolean;
}

/** The functions whose results are values like one argument's, by the position of that argument. */
const COLUMN_ARGUMENTS: ReadonlyMap<string, number> = new Map([
  ['min', 0],
  ['max', 0],
  ['date_trunc', 1],
  // `x AT TIME ZONE zone`
  ['timezone', 1],
]);

/** The type a TypeCast names. */
export function castOf(node: AstNode): Cast | undefined {
  const typeName = node.node('typeName');
  const element = typeName?.strings('names').at(-1);
  if (!typeName || element === undefined) {
    return undefined;
  }
  const type = typeName.nodes('arrayBounds').length > 0 ? `${element}[]` : element;
  // The typed-literal form is the only cast the parser gives no location.
  return { type, literal: node.number('location') === -1 };
}

/** The name of a called function, when it is unqualified or in `pg_catalog`. */
export function builtInName(call: AstNode): string | undefined {
  const names = call.strings('funcname');
  return names.length === 1 || names[0] === 'pg_catalog' ? names.at(-1) : undefined;
}

/** The values a CASE, COALESCE, GREATEST or LEAST chooses from; undefined for any other node. */
export function resultsOf(node: AstNode): readonly AstNode[] | undefined {
  if (node.is('CaseExpr')) {
    const results = [...node.nodes('args').map((when) => when.node('result')), node.node('defresult')];
    return results.filter((result) => result !== undefined);
  }
  return node.is('CoalesceExpr') || node.is('MinMaxExpr') ? node.nodes('args') : undefined;
}

export function isInterval(node: AstNode | undefined): boolean {
  return node?.is('TypeCast') === true && castOf(node)?.type === 'interval';
}

/** Whether a node is the constant NULL, which has no type of its own. */
export function isNull(node: AstNode): boolean {
  return node.is('A_Const') && node.fields.isnull === true;
}

/**
 * The column whose values an expression has: a column itself, also under COLLATE, the one under a function of
 * `COLUMN_ARGUMENTS`, that of the first result of a CASE, COALESCE, GREATEST or LEAST that has one, or the one an
 * interval is added to or subtracted from.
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
    const operator = operand.strings('name').at(-1);
    if (operand.string('kind') !== 'AEXPR_OP' || (operator !== '+' && operator !== '-')) {
      return undefined;
    }
    const left = operand.node('lexpr');
    const right = operand.node('rexpr');
    if (isInterval(right)) {
      return columnIn(left);
    }
    return isInterval(left) ? columnIn(right) : undefined;
  }
  for (const result of resultsOf(operand) ?? []) {
    const column = columnIn(result);
    if (column) {
      return column;
    }
  }
  return undefined;
}
