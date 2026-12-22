import type { ColumnReference } from './catalog-columns.ts';
import type { Cast } from './expressions.ts';
import { builtInName, castOf, columnIn, isInterval, isNull, resultsOf, typeOf } from './expressions.ts';
import type { AstNode } from './pg-ast.ts';
import { differsByInterval } from './pg-types.ts';
import type { ComparedColumn, Level } from './query-scope.ts';
import { comparedColumnAt, levelsOf } from './query-scope.ts';

/** The uses that compare or bound, which a column or a type has a value for. */
export type ComparisonUse =
  /** Compared for equality, or assigned. */
  | 'equality'
  /** Compared with `<`, `>`, `<=` or `>=`. */
  | 'range'
  /** The lower bound of a BETWEEN. */
  | 'lower'
  /** The upper bound of a BETWEEN. */
  | 'upper';

/** What the statement does with a parameter. */
export type ParameterUseKind =
  | ComparisonUse
  /** A LIKE, ILIKE or SIMILAR TO pattern. */
  | 'pattern'
  /** The escape character of a pattern. */
  | 'escape'
  /** The field name of `date_trunc`, `date_part` or `extract`. */
  | 'unit'
  /** The time zone of `AT TIME ZONE`. */
  | 'zone'
  /** The list of an `ANY` or `ALL`, or an array operand. */
  | 'array'
  /** The `text[]` of a jsonb path or key operator. */
  | 'path'
  /** Compared with the elements of an array. */
  | 'element'
  /** Added or subtracted. */
  | 'shift'
  /** The offset of a RANGE frame, a distance in the ORDER BY column. */
  | 'distance'
  /** Has an interval or the current timestamp added or subtracted. */
  | 'instant'
  /** Added to or subtracted from the current timestamp, or the offset of a RANGE frame over a cast to a date or time. */
  | 'duration'
  /**
   * Multiplied, divided, counts the rows of a window frame, or is a CASE result or GREATEST or LEAST argument
   * with no typed sibling and no column beside it.
   */
  | 'number'
  /** An operand of `%`. */
  | 'modulo'
  /** Takes its type from a sibling branch of a CASE, COALESCE, GREATEST or LEAST. */
  | 'untyped'
  /** A boolean condition of its own, or the operand of `IS TRUE` and the like. */
  | 'condition'
  /** A sort, group or DISTINCT ON item. */
  | 'key'
  /** The LIMIT count. */
  | 'limit'
  /** The OFFSET count. */
  | 'offset'
  /** Every use that says nothing more about the value. */
  | 'other';

export function isComparisonUse(use: ParameterUseKind): use is ComparisonUse {
  return use === 'equality' || use === 'range' || use === 'lower' || use === 'upper';
}

/** One `$n` as written in the statement. */
export interface ParameterUse {
  /** `ParamRef.location`: a UTF-8 byte offset into the SQL. */
  readonly location: number;
  readonly use: ParameterUseKind;
  /**
   * The column the parameter is compared with or assigned to; `table` is set when the column can be placed, and `name`
   * is then the table's own, which a derived table may rename.
   */
  readonly column?: { readonly name: string; readonly table?: string };
  /**
   * The type the value must have: the innermost cast around the parameter, else the element type of the cast around its
   * array, else the type of the operand it is compared with. `literal` marks the typed-literal form (`interval $1`).
   */
  readonly cast?: Cast;
}

/** The parameter an operand is. */
interface Operand {
  readonly location: number;
  readonly cast: ParameterUse['cast'];
}

/** A parameter the walk recorded. */
interface FoundParameter extends Operand {
  readonly use: ParameterUseKind;
  readonly column: ComparedColumn | undefined;
}

const COMPARISON_USES: ReadonlyMap<string, ParameterUseKind> = new Map([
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
const PAIRED_KIND_USES: ReadonlyMap<string, ParameterUseKind> = new Map([
  ['AEXPR_DISTINCT', 'equality'],
  ['AEXPR_NOT_DISTINCT', 'equality'],
  ['AEXPR_NULLIF', 'equality'],
  ['AEXPR_LIKE', 'pattern'],
  ['AEXPR_ILIKE', 'pattern'],
  ['AEXPR_SIMILAR', 'pattern'],
]);

/** The operators that read an `ARRAY[...]` operand element by element. */
const ARRAY_OPERATORS: ReadonlySet<string> = new Set(['=', '<>', '@>', '<@', '&&']);

/** The operators whose right operand is a `text[]` of keys. */
const PATH_OPERATORS: ReadonlySet<string> = new Set(['#>', '#>>', '#-', '?|', '?&']);

/** The bit of `WindowDef.frameOptions` that marks a RANGE frame. */
const FRAMEOPTION_RANGE = 0x00_00_02;

/** The functions the grammar wraps a LIKE or SIMILAR TO pattern in: the pattern, then the escape character. */
const PATTERN_WRAPPERS: ReadonlySet<string> = new Set(['like_escape', 'similar_to_escape']);

/** The use of the operands of an operator, by its possibly qualified name; an IN over a subquery has no name. */
function useOfOperator(names: readonly string[]): ParameterUseKind {
  return COMPARISON_USES.get(names.at(-1) ?? '=') ?? 'other';
}

/** An `ARRAY[...]` operand: its elements, and the type the innermost array cast around it gives each of them. */
interface ArrayOperand {
  readonly elements: readonly AstNode[];
  readonly elementCast: Cast | undefined;
}

/** The `ARRAY[...]` an operand is, possibly under casts. */
function arrayIn(node: AstNode | undefined): ArrayOperand | undefined {
  if (node?.is('TypeCast')) {
    const inner = arrayIn(node.node('arg'));
    const type = castOf(node);
    const elementCast = type?.isArray ? { type: type.type, isArray: false, literal: false } : undefined;
    return inner && { elements: inner.elements, elementCast: inner.elementCast ?? elementCast };
  }
  return node?.is('A_ArrayExpr') ? { elements: node.nodes('elements'), elementCast: undefined } : undefined;
}

/** Whether an operand is a point in time with a time of day, which a number cannot be added to. */
function isInstant(node: AstNode | undefined): boolean {
  const type = typeOf(node);
  return type !== undefined && !type.isArray && (type.type === 'timestamp' || type.type === 'timestamptz');
}

/** The uses of the left and the right operand of an operator. */
function operandUses(
  names: readonly string[],
  left: AstNode | undefined,
  right: AstNode | undefined
): readonly [ParameterUseKind, ParameterUseKind] {
  const name = names.at(-1) ?? '';
  const use = useOfOperator(names);
  if (PATH_OPERATORS.has(name)) {
    return [use, 'path'];
  }
  if (name !== '+' && name !== '-') {
    return [use, use];
  }
  // What a column is subtracted from is a value like the column's.
  const fromColumn = name === '-' && parameterIn(left) && right?.is('ColumnRef');
  let leftUse: ParameterUseKind = fromColumn ? 'equality' : 'shift';
  if (isInstant(right)) {
    leftUse = name === '+' ? 'duration' : 'instant';
  } else if (isInterval(right)) {
    leftUse = 'instant';
  }
  let rightUse: ParameterUseKind = 'shift';
  if (isInstant(left)) {
    rightUse = 'duration';
  } else if (isInterval(left)) {
    // Only another interval can be subtracted from an interval.
    rightUse = name === '+' ? 'instant' : 'duration';
  }
  return [leftUse, rightUse];
}

function isPatternWrapper(node: AstNode): boolean {
  return node.is('FuncCall') && PATTERN_WRAPPERS.has(node.strings('funcname').at(-1) ?? '');
}

/** The parameter an operand is, possibly under casts, COLLATE or the function around a pattern, with its innermost cast. */
function parameterIn(node: AstNode | undefined): Operand | undefined {
  if (node?.is('TypeCast')) {
    const inner = parameterIn(node.node('arg'));
    return inner && { location: inner.location, cast: inner.cast ?? castOf(node) };
  }
  if (node?.is('CollateClause')) {
    return parameterIn(node.node('arg'));
  }
  if (node && isPatternWrapper(node)) {
    return parameterIn(node.nodes('args')[0]);
  }
  return node?.is('ParamRef') ? { location: node.number('location') ?? 0, cast: undefined } : undefined;
}

function holdsParameter(node: AstNode): boolean {
  return node.is('ParamRef') || node.children().some(holdsParameter);
}

/** The type of the other operand, unless it is a cast that holds a parameter of its own. */
function operandCast(operand: AstNode | undefined): ParameterUse['cast'] {
  if (operand?.is('TypeCast') && holdsParameter(operand)) {
    return undefined;
  }
  const type = typeOf(operand);
  return type && { ...type, literal: false };
}

/** Whether no value branch has a type: each is NULL or a parameter without a cast. */
function allUntyped(branches: readonly AstNode[]): boolean {
  return branches.every((node) => {
    const parameter = parameterIn(node);
    return isNull(node) || (parameter !== undefined && parameter.cast === undefined);
  });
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
    } else if (node.is('BooleanTest')) {
      this.record(node.node('arg'), 'condition', level);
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
      this.fieldArguments(node, level);
      if (isPatternWrapper(node)) {
        this.record(node.nodes('args')[1], 'escape', level);
      }
    } else if (node.is('UpdateStmt') || node.is('OnConflictClause')) {
      for (const target of node.nodes('targetList')) {
        const name = target.string('name');
        this.add(target.node('val'), 'equality', name === undefined ? undefined : { name, references: [] });
      }
    } else if (node.is('TypeCast') || node.is('ParamRef')) {
      this.record(node, 'other', level);
    }
  }

  /** The arguments of a built-in call that name a field or a time zone. */
  private fieldArguments(call: AstNode, level: Level): void {
    const name = builtInName(call);
    const args = call.nodes('args');
    if (name === 'date_trunc' || name === 'date_part' || name === 'extract') {
      this.record(args[0], 'unit', level);
    } else if (name === 'timezone' && args.length === 2) {
      // `x AT LOCAL` is `timezone(x)`, whose only argument is no zone.
      this.record(args[0], 'zone', level);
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
    let use: ParameterUseKind = column ? 'distance' : 'number';
    const cast = column?.is('TypeCast') ? castOf(column) : undefined;
    if (cast && !cast.isArray && differsByInterval(cast.type)) {
      use = 'duration';
    }
    this.recordAll([window.node('startOffset'), window.node('endOffset')], use, level, column);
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
        for (const element of array.elements) {
          this.pair(left, element, level, use, use, array.elementCast);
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
    const leftArray = arrayIn(left);
    const array = leftArray ?? arrayIn(right);
    if (array && ARRAY_OPERATORS.has(names.at(-1) ?? '')) {
      for (const element of array.elements) {
        this.record(element, 'element', level, leftArray ? right : left, array.elementCast);
      }
      this.record(leftArray ? right : left, 'array', level);
      return;
    }
    const [leftUse, rightUse] = operandUses(names, left, right);
    this.pair(left, right, level, leftUse, rightUse);
  }

  /** Records the bounds of a BETWEEN, and the value they bound when that is the parameter. */
  private between(value: AstNode | undefined, bounds: readonly AstNode[], level: Level): void {
    const [lower, upper] = bounds;
    const typed = bounds.find((bound) => columnIn(bound)) ?? bounds.find((bound) => typeOf(bound));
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
    this.compareWithQuery(items, subselect, level, level, useOfOperator(node.strings('operName')));
  }

  /**
   * Pairs `items`, the operands at `level`, with the outputs of a query written at `outer` by position: the targets of
   * every arm of a set operation, each at its own level, and every row of a VALUES list.
   */
  private compareWithQuery(
    items: readonly (AstNode | undefined)[],
    select: AstNode,
    outer: Level,
    level: Level,
    use: ParameterUseKind
  ): void {
    const { level: inner, beside } = levelsOf(select, outer);
    for (const arm of [select.node('larg'), select.node('rarg')]) {
      if (arm) {
        this.compareWithQuery(items, arm, beside, level, use);
      }
    }
    const targets = select.nodes('targetList').map((target) => target.node('val'));
    for (const [index, item] of items.entries()) {
      this.record(item, use, inner, targets[index]);
      this.record(targets[index], use, level, item);
    }
    for (const row of select.nodes('valuesLists')) {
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
    this.branches(resultsOf(node) ?? [], level, 'number');
  }

  /** Records the parameters among value branches; `alone` is their use when no branch has a type. */
  private branches(nodes: readonly AstNode[], level: Level, alone: ParameterUseKind): void {
    this.recordAll(nodes, allUntyped(nodes) ? alone : 'untyped', level);
  }

  /**
   * Records two compared operands, either of which may be the parameter; rows are compared by position. `elementCast` is
   * that of the array the right operand is an element of.
   */
  private pair(
    left: AstNode | undefined,
    right: AstNode | undefined,
    level: Level,
    use: ParameterUseKind,
    rightUse: ParameterUseKind = use,
    elementCast?: Cast
  ): void {
    if (left?.is('RowExpr') && right?.is('RowExpr')) {
      const others = right.nodes('args');
      for (const [index, item] of left.nodes('args').entries()) {
        this.pair(item, others[index], level, use, rightUse);
      }
      return;
    }
    this.side(left, use, level, right);
    this.side(right, rightUse, level, left, elementCast);
  }

  /**
   * Records one compared operand. Beside a column, the parameters of a CASE, COALESCE, GREATEST or LEAST whose only
   * typed results lead to a column are compared with the other column one by one.
   */
  private side(
    operand: AstNode | undefined,
    use: ParameterUseKind,
    level: Level,
    other: AstNode | undefined,
    elementCast?: Cast
  ): void {
    const results = operand && resultsOf(operand);
    if (results && columnIn(other) && allUntyped(results.filter((result) => !columnIn(result)))) {
      this.recordAll(results, use, level, other);
    } else {
      this.record(operand, use, level, other, elementCast);
    }
  }

  private recordAll(
    operands: readonly (AstNode | undefined)[],
    use: ParameterUseKind,
    level: Level,
    column?: AstNode
  ): void {
    for (const operand of operands) {
      this.record(operand, use, level, column);
    }
  }

  /**
   * Records the parameter `operand` is, if it is one. `other` is the operand it goes with, which counts when it stands for
   * a column of `level` (`columnIn`) or is a cast.
   */
  private record(
    operand: AstNode | undefined,
    use: ParameterUseKind,
    level: Level,
    other?: AstNode,
    elementCast?: Cast
  ): void {
    // Following the column is not worth it for an operand that is no parameter.
    const column = parameterIn(operand) && columnIn(other);
    this.add(operand, use, column && comparedColumnAt(column, level), operandCast(other), elementCast);
  }

  /**
   * Records the parameter `operand` is, if it is one that is not recorded yet. `cast` is that of the other operand, and
   * `elementCast` that of the array around the parameter. The first record wins: the outer node is walked first, and an
   * ORDER BY alias walks its target a second time.
   */
  private add(
    operand: AstNode | undefined,
    use: ParameterUseKind,
    compared?: ComparedColumn,
    cast?: ParameterUse['cast'],
    elementCast?: Cast
  ): void {
    const parameter = parameterIn(operand);
    if (!parameter || this.found.has(parameter.location)) {
      return;
    }
    this.found.set(parameter.location, {
      location: parameter.location,
      cast: parameter.cast ?? elementCast ?? (isComparisonUse(use) ? cast : undefined),
      use,
      column: compared,
    });
  }
}

/**
 * The first reference of a compared column that a table owns gives its name and table. Without one, a computed column is
 * no column: its name says nothing about its values.
 */
function placedColumn(
  { name, references, computed }: ComparedColumn,
  owners: ReadonlyMap<ColumnReference, readonly string[]>
): ParameterUse['column'] {
  for (const reference of references) {
    const table = owners.get(reference)?.[0];
    if (table !== undefined) {
      return { name: reference.column, table };
    }
  }
  return computed ? undefined : { name };
}

/** A found parameter as reported, its column carrying the table it is placed in. */
export function parameterUse(
  { location, use, column, cast }: FoundParameter,
  owners: ReadonlyMap<ColumnReference, readonly string[]>
): ParameterUse {
  const placed = column && placedColumn(column, owners);
  const computedType = !placed && isComparisonUse(use) ? column?.computed?.type : undefined;
  const type = cast ?? (computedType && { ...computedType, literal: false });
  return {
    location,
    use,
    ...(placed && { column: placed }),
    ...(type && { cast: type }),
  };
}
