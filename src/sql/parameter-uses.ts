import type { ColumnReference } from './catalog-columns.ts';
import type { AstNode } from './pg-ast.ts';
import type { ComparedColumn, Level } from './query-scope.ts';
import { comparedColumnAt, levelsOf } from './query-scope.ts';

/**
 * What the statement does with a parameter. `lower` and `upper` are the bounds of a BETWEEN, `array` is the list of an
 * `ANY` or `ALL`, `element` is compared with the elements of an array, `shift` is added or subtracted, `instant` has an
 * interval or the current timestamp added or subtracted, `duration` is added to or subtracted from the current timestamp, `number` is multiplied,
 * divided or counts the rows of a window frame, `modulo` is an operand of `%`, `untyped` takes its
 * type from a sibling branch of a CASE or COALESCE, `condition` is a boolean condition of its own, `key` is a sort,
 * group or DISTINCT ON item, `escape` is the escape character of a pattern, and `other` covers every use that says
 * nothing more about the value.
 */
export type ParameterRole =
  | 'equality'
  | 'range'
  | 'lower'
  | 'upper'
  | 'pattern'
  | 'escape'
  | 'array'
  | 'element'
  | 'shift'
  | 'instant'
  | 'duration'
  | 'number'
  | 'modulo'
  | 'untyped'
  | 'condition'
  | 'key'
  | 'limit'
  | 'offset'
  | 'other';

/** One `$n` as written in the statement. */
export interface ParameterUse {
  /** `ParamRef.location`: a UTF-8 byte offset into the SQL. */
  readonly location: number;
  readonly use: ParameterRole;
  /**
   * The column the parameter is compared with or assigned to; `table` is set when the column can be placed, and `name`
   * is then the table's own, which a derived table may rename.
   */
  readonly column?: { readonly name: string; readonly table?: string };
  /**
   * The type the value must have, an array type ending in `[]`: the innermost cast around the parameter, else the cast
   * of the operand it is compared with. `literal` marks the typed-literal form (`interval $1`).
   */
  readonly cast?: { readonly type: string; readonly literal: boolean };
}

/** The parameter an operand is. */
interface Operand {
  readonly location: number;
  readonly cast: ParameterUse['cast'];
}

/** A parameter the walk recorded. */
interface FoundParameter extends Operand {
  readonly use: ParameterRole;
  readonly column: ComparedColumn | undefined;
}

const COMPARISON_USES: ReadonlyMap<string, ParameterRole> = new Map([
  ['=', 'equality'],
  ['<>', 'equality'],
  ['<', 'range'],
  ['>', 'range'],
  ['<=', 'range'],
  ['>=', 'range'],
  ['@>', 'equality'],
  ['<@', 'equality'],
  ['&&', 'equality'],
  ['+', 'shift'],
  ['-', 'shift'],
  ['*', 'number'],
  ['/', 'number'],
  ['%', 'modulo'],
]);

/** The A_Expr kinds, besides a plain operator, that compare their two operands. */
const PAIRED_KIND_USES: ReadonlyMap<string, ParameterRole> = new Map([
  ['AEXPR_DISTINCT', 'equality'],
  ['AEXPR_NOT_DISTINCT', 'equality'],
  ['AEXPR_NULLIF', 'equality'],
  ['AEXPR_LIKE', 'pattern'],
  ['AEXPR_ILIKE', 'pattern'],
  ['AEXPR_SIMILAR', 'pattern'],
]);

/** The operators that read an `ARRAY[...]` operand element by element. */
const ARRAY_OPERATORS: ReadonlySet<string> = new Set(['=', '<>', '@>', '<@', '&&']);

/** The uses whose value takes the type the other operand is cast to. */
const TYPED_BY_OPERAND: ReadonlySet<ParameterRole> = new Set(['equality', 'range', 'lower', 'upper']);

/** The functions and keywords that give the current timestamp. */
const INSTANT_FUNCTIONS: ReadonlySet<string> = new Set([
  'now',
  'transaction_timestamp',
  'statement_timestamp',
  'clock_timestamp',
]);
const INSTANT_KEYWORDS: ReadonlySet<string> = new Set([
  'SVFOP_CURRENT_TIMESTAMP',
  'SVFOP_CURRENT_TIMESTAMP_N',
  'SVFOP_LOCALTIMESTAMP',
  'SVFOP_LOCALTIMESTAMP_N',
]);

/** The bit of `WindowDef.frameOptions` that marks a RANGE frame. */
const FRAMEOPTION_RANGE = 0x00_00_02;

/** The functions the grammar wraps a LIKE or SIMILAR TO pattern in: the pattern, then the escape character. */
const PATTERN_WRAPPERS: ReadonlySet<string> = new Set(['like_escape', 'similar_to_escape']);

/** The use of the operands of an operator, by its possibly qualified name; an IN over a subquery has no name. */
function useOfOperator(names: readonly string[]): ParameterRole {
  return COMPARISON_USES.get(names.at(-1) ?? '=') ?? 'other';
}

/** The `ARRAY[...]` an operand is, possibly under casts. */
function arrayIn(node: AstNode | undefined): AstNode | undefined {
  if (node?.is('TypeCast')) {
    return arrayIn(node.node('arg'));
  }
  return node?.is('A_ArrayExpr') ? node : undefined;
}

function isCurrentInstant(node: AstNode | undefined): boolean {
  if (node?.is('SQLValueFunction')) {
    return INSTANT_KEYWORDS.has(node.string('op') ?? '');
  }
  if (!node?.is('FuncCall')) {
    return false;
  }
  const names = node.strings('funcname');
  const builtIn = names.length === 1 || names[0] === 'pg_catalog';
  return builtIn && INSTANT_FUNCTIONS.has(names.at(-1) ?? '');
}

/** The type a TypeCast names. */
function castOf(node: AstNode): ParameterUse['cast'] {
  const typeName = node.node('typeName');
  const element = typeName?.strings('names').at(-1);
  if (!typeName || element === undefined) {
    return undefined;
  }
  const type = typeName.nodes('arrayBounds').length > 0 ? `${element}[]` : element;
  // The typed-literal form is the only cast the parser gives no location.
  return { type, literal: node.number('location') === -1 };
}

function isPatternWrapper(node: AstNode): boolean {
  return node.is('FuncCall') && PATTERN_WRAPPERS.has(node.strings('funcname').at(-1) ?? '');
}

/** The parameter an operand is, possibly under casts or the function around a pattern, with its innermost cast. */
function parameterIn(node: AstNode | undefined): Operand | undefined {
  if (node?.is('TypeCast')) {
    const inner = parameterIn(node.node('arg'));
    return inner && { location: inner.location, cast: inner.cast ?? castOf(node) };
  }
  if (node && isPatternWrapper(node)) {
    return parameterIn(node.nodes('args')[0]);
  }
  return node?.is('ParamRef') ? { location: node.number('location') ?? 0, cast: undefined } : undefined;
}

function holdsParameter(node: AstNode): boolean {
  return node.is('ParamRef') || node.children().some(holdsParameter);
}

/** The type the other operand is cast to, when that cast holds no parameter of its own. */
function operandCast(operand: AstNode | string | undefined): ParameterUse['cast'] {
  if (typeof operand === 'string' || !operand?.is('TypeCast') || holdsParameter(operand)) {
    return undefined;
  }
  const cast = castOf(operand);
  return cast && { type: cast.type, literal: false };
}

/** Whether a node is the constant NULL, which has no type of its own. */
function isNull(node: AstNode): boolean {
  return node.is('A_Const') && node.fields.isnull === true;
}

/**
 * The parameters of one statement. The node that says how a parameter is used (a comparison, a condition, a CASE or
 * COALESCE, an UPDATE SET, LIMIT or OFFSET) is above it in the tree, so it records the parameter first. A cast or
 * parameter that no such node claimed is recorded as `other`.
 */
export class ParameterUses {
  /** By location. */
  readonly found = new Map<number, FoundParameter>();

  /** Records what `node` says about the parameters under it. */
  claim(node: AstNode, level: Level): void {
    this.recordAll([node.node('whereClause'), node.node('havingClause')], 'condition', level);
    if (node.is('A_Expr')) {
      this.comparison(node, level);
    } else if (node.is('SubLink')) {
      this.subLink(node, level);
    } else if (node.is('CaseExpr')) {
      this.caseExpr(node, level);
    } else if (node.is('CoalesceExpr')) {
      this.branches(node.nodes('args'), level, 'other');
    } else if (node.is('MinMaxExpr')) {
      this.branches(node.nodes('args'), level, 'number');
    } else if (node.is('WindowDef')) {
      this.windowFrame(node, level);
    } else if (node.is('SelectStmt')) {
      this.selectClauses(node, level);
    } else if (node.is('JoinExpr')) {
      this.record(node.node('quals'), 'condition', level);
    } else if (node.is('BoolExpr')) {
      this.recordAll(node.nodes('args'), 'condition', level);
    } else if (node.is('SortBy')) {
      this.record(node.node('node'), 'key', level);
    } else if (node.is('FuncCall')) {
      this.record(node.node('agg_filter'), 'condition', level);
      if (isPatternWrapper(node)) {
        this.record(node.nodes('args')[1], 'escape', level);
      }
    } else if (node.is('UpdateStmt')) {
      for (const target of node.nodes('targetList')) {
        this.record(target.node('val'), 'equality', level, target.string('name'));
      }
    } else if (node.is('TypeCast') || node.is('ParamRef')) {
      this.record(node, 'other', level);
    }
  }

  private selectClauses(select: AstNode, level: Level): void {
    this.record(select.node('limitCount'), 'limit', level);
    this.record(select.node('limitOffset'), 'offset', level);
    this.recordAll([...select.nodes('groupClause'), ...select.nodes('distinctClause')], 'key', level);
  }

  /** A RANGE offset is a distance in the ORDER BY column; ROWS and GROUPS offsets are counts. */
  private windowFrame(window: AstNode, level: Level): void {
    const order = window.nodes('orderClause');
    // oxlint-disable-next-line no-bitwise -- frameOptions is a bit set
    const isRange = ((window.number('frameOptions') ?? 0) & FRAMEOPTION_RANGE) !== 0;
    const column = isRange && order.length === 1 ? order[0]?.node('node') : undefined;
    for (const offset of [window.node('startOffset'), window.node('endOffset')]) {
      this.record(offset, column ? 'shift' : 'number', level, column);
    }
  }

  private comparison(node: AstNode, level: Level): void {
    const kind = node.string('kind') ?? '';
    const left = node.node('lexpr');
    const right = node.node('rexpr');
    const items = right?.is('List') ? right.nodes('items') : [];
    if (kind === 'AEXPR_OP') {
      this.operator(node.strings('name'), left, right, level);
    } else if (kind === 'AEXPR_IN') {
      for (const item of items) {
        this.pair(left, item, level, 'equality');
      }
    } else if (kind.includes('BETWEEN')) {
      this.between(left, items, level);
    } else if (kind === 'AEXPR_OP_ANY' || kind === 'AEXPR_OP_ALL') {
      const array = arrayIn(right);
      if (array) {
        const use = useOfOperator(node.strings('name'));
        for (const element of array.nodes('elements')) {
          this.pair(left, element, level, use);
        }
      } else {
        this.record(right, 'array', level, left);
        this.record(left, 'element', level, right);
      }
    } else {
      const use = PAIRED_KIND_USES.get(kind);
      if (use) {
        this.pair(left, right, level, use);
      }
    }
  }

  private operator(
    names: readonly string[],
    left: AstNode | undefined,
    right: AstNode | undefined,
    level: Level
  ): void {
    const name = names.at(-1) ?? '';
    const leftArray = arrayIn(left);
    const array = leftArray ?? arrayIn(right);
    if (array && ARRAY_OPERATORS.has(name)) {
      for (const element of array.nodes('elements')) {
        this.record(element, 'element', level, leftArray ? right : left);
      }
      this.record(leftArray ? right : left, 'array', level);
      return;
    }
    if ((name === '+' || name === '-') && isCurrentInstant(left)) {
      this.record(right, 'duration', level);
    } else if (name === '+' && isCurrentInstant(right)) {
      this.record(left, 'duration', level);
    } else if (name === '-' && isCurrentInstant(right)) {
      this.record(left, 'instant', level);
    } else if (name === '-' && parameterIn(left) && right?.is('ColumnRef')) {
      // What a column is subtracted from is a value like the column's.
      this.record(left, 'equality', level, right);
    } else {
      this.pair(left, right, level, useOfOperator(names));
    }
  }

  /** Records the bounds of a BETWEEN, and the value they bound when that is the parameter. */
  private between(value: AstNode | undefined, bounds: readonly AstNode[], level: Level): void {
    const [lower, upper] = bounds;
    const typed = bounds.find((bound) => bound.is('ColumnRef')) ?? bounds.find((bound) => bound.is('TypeCast'));
    this.record(value, 'range', level, typed);
    this.pair(value, lower, level, 'range', 'lower');
    this.pair(value, upper, level, 'range', 'upper');
  }

  /** `x IN (SELECT ...)` and `x <op> ANY | ALL (SELECT ...)`: the operand is compared with the subquery's targets. */
  private subLink(node: AstNode, level: Level): void {
    const type = node.string('subLinkType');
    const subselect = node.node('subselect');
    if ((type !== 'ANY_SUBLINK' && type !== 'ALL_SUBLINK') || !subselect) {
      return;
    }
    const test = node.node('testexpr');
    const items = test?.is('RowExpr') ? test.nodes('args') : [test];
    const targets = subselect.nodes('targetList').map((target) => target.node('val'));
    const use = useOfOperator(node.strings('operName'));
    const inner = levelsOf(subselect, level).level;
    for (const [index, item] of items.entries()) {
      this.record(item, use, inner, targets[index]);
    }
    for (const row of subselect.nodes('valuesLists')) {
      const values = row.is('List') ? row.nodes('items') : [];
      for (const [index, value] of values.entries()) {
        this.record(value, use, level, items[index]);
      }
    }
  }

  private caseExpr(node: AstNode, level: Level): void {
    const value = node.node('arg');
    const whens = node.nodes('args');
    // `CASE x WHEN y` compares x with each y; without x, each WHEN is a condition.
    for (const when of whens) {
      if (value) {
        this.pair(value, when.node('expr'), level, 'equality');
      } else {
        this.record(when.node('expr'), 'condition', level);
      }
    }
    this.branches([...whens.map((when) => when.node('result')), node.node('defresult')], level, 'number');
  }

  /** Records the parameters among value branches; `alone` is their use when no branch has a type. */
  private branches(nodes: readonly (AstNode | undefined)[], level: Level, alone: ParameterRole): void {
    const present = nodes.filter((node) => node !== undefined);
    const untypedParameter = (node: AstNode): boolean => {
      const parameter = parameterIn(node);
      return parameter !== undefined && parameter.cast === undefined;
    };
    const use = present.every((node) => isNull(node) || untypedParameter(node)) ? alone : 'untyped';
    this.recordAll(present, use, level);
  }

  /** Records two compared operands, either of which may be the parameter; rows are compared by position. */
  private pair(
    left: AstNode | undefined,
    right: AstNode | undefined,
    level: Level,
    use: ParameterRole,
    rightUse: ParameterRole = use
  ): void {
    if (left?.is('RowExpr') && right?.is('RowExpr')) {
      const others = right.nodes('args');
      for (const [index, item] of left.nodes('args').entries()) {
        this.pair(item, others[index], level, use, rightUse);
      }
      return;
    }
    const beside = (own: ParameterRole, other: AstNode | undefined): ParameterRole =>
      own === 'shift' && other?.is('TypeCast') && castOf(other)?.type === 'interval' ? 'instant' : own;
    this.record(left, beside(use, right), level, right);
    this.record(right, beside(rightUse, left), level, left);
  }

  private recordAll(operands: readonly (AstNode | undefined)[], use: ParameterRole, level: Level): void {
    for (const operand of operands) {
      this.record(operand, use, level);
    }
  }

  /**
   * Records the parameter `operand` is, if it is one that is not recorded yet. `column` is what it goes with: the other
   * operand, which counts when it is a column of `level` or a cast, or the name an UPDATE SET assigns to. The first
   * record wins: the outer node is walked first, and an ORDER BY alias walks its target a second time.
   */
  private record(operand: AstNode | undefined, use: ParameterRole, level: Level, column?: AstNode | string): void {
    const parameter = parameterIn(operand);
    if (!parameter || this.found.has(parameter.location)) {
      return;
    }
    let compared: ComparedColumn | undefined;
    if (typeof column === 'string') {
      compared = { name: column, references: [] };
    } else if (column?.is('ColumnRef')) {
      compared = comparedColumnAt(column, level);
    }
    const cast = parameter.cast ?? (TYPED_BY_OPERAND.has(use) ? operandCast(column) : undefined);
    this.found.set(parameter.location, { location: parameter.location, cast, use, column: compared });
  }
}

/** The first reference of a compared column that a table owns gives its name and table. */
function placedColumn(
  { name, references }: ComparedColumn,
  owners: ReadonlyMap<ColumnReference, readonly string[]>
): NonNullable<ParameterUse['column']> {
  for (const reference of references) {
    const table = owners.get(reference)?.[0];
    if (table !== undefined) {
      return { name: reference.column, table };
    }
  }
  return { name };
}

/** A found parameter as reported, its column carrying the table it is placed in. */
export function parameterUse(
  { location, use, column, cast }: FoundParameter,
  owners: ReadonlyMap<ColumnReference, readonly string[]>
): ParameterUse {
  return {
    location,
    use,
    ...(column && { column: placedColumn(column, owners) }),
    ...(cast && { cast }),
  };
}
