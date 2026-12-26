import type { ColumnReference } from './catalog-columns.ts';
import type { SqlType } from './expressions.ts';
import { builtInName, castOf, columnIn, isInterval, isNull, resultsOf, scalarTypeOf, typeOf } from './expressions.ts';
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
  /** The container the other operand of `<@` or `@>` is in. */
  | 'container'
  /** An operand of `<<`, `>>`, `&<`, `&>` or `-|-`: a bit count for a shift, else a value like the other operand. */
  | 'beside'
  /** A LIKE, ILIKE or SIMILAR TO pattern. */
  | 'pattern'
  /** The escape character of a pattern. */
  | 'escape'
  /** The field name of `date_trunc`, `date_part` or `extract`. */
  | 'unit'
  /** The time zone of `AT TIME ZONE`. */
  | 'zone'
  /** The text `to_number` or `pg_size_bytes` reads a number from, or the format it is read by. */
  | 'numeral'
  /** The list of an `ANY` or `ALL`, or an array operand. */
  | 'array'
  /** The `text[]` of a jsonb path or key operator. */
  | 'path'
  /** Compared with the elements of an array. */
  | 'element'
  /** Added or subtracted. */
  | 'shift'
  /** Added to or subtracted from another parameter, neither with a cast. */
  | 'pairedShift'
  /** The offset of a RANGE frame, a distance in the ORDER BY column. */
  | 'distance'
  /** Has an interval or the current timestamp added or subtracted, or is converted by `AT TIME ZONE`. */
  | 'instant'
  /** Added to or subtracted from the current timestamp, or the offset of a RANGE frame over a cast to a date or time. */
  | 'duration'
  /**
   * Multiplied, divided, counts the rows of a window frame, or is a CASE result or GREATEST or LEAST argument
   * with no typed sibling and no column beside it.
   */
  | 'number'
  /** Takes its type from a sibling branch of a CASE, COALESCE, GREATEST or LEAST. */
  | 'untyped'
  /** A boolean condition of its own, or the operand of `IS TRUE` and the like. */
  | 'condition'
  /** The operand of IS NULL or IS NOT NULL. */
  | 'nullTest'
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

/** Whether the parameter is valued from the type of the operand it goes with. */
export function takesOperandType(use: ParameterUseKind): boolean {
  return isComparisonUse(use) || use === 'container' || use === 'beside';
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
   * array, else the type of the operand it is compared with.
   */
  readonly cast?: SqlType;
  /** Set when the innermost cast around the parameter is the typed-literal form (`interval $1`). */
  readonly typedLiteral?: boolean;
  /**
   * Where Postgres points when it refuses the addend, as a UTF-8 byte offset into the SQL: the `+` or `-` of a `shift`,
   * and the parameter of a `distance` itself.
   */
  readonly refusalLocation?: number;
}

/** The parameter an operand is. */
interface Operand {
  readonly location: number;
  readonly cast: ParameterUse['cast'];
  readonly typedLiteral?: boolean;
}

/** One side of a comparison or an operator, which may be a parameter. */
interface Side {
  readonly node: AstNode | undefined;
  readonly use: ParameterUseKind;
  /** The type the array around it gives it. */
  readonly elementCast?: SqlType | undefined;
  /** `A_Expr.location` of the operator it is an operand of. */
  readonly operatorLocation?: number | undefined;
}

/** A parameter the walk recorded. */
interface FoundParameter extends Operand {
  readonly use: ParameterUseKind;
  readonly column: ComparedColumn | undefined;
  readonly refusalLocation?: number;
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
  // Distances of pgvector and PostGIS, between two values of one type.
  ['<->', 'equality'],
  ['<=>', 'equality'],
  ['<#>', 'equality'],
  ['<+>', 'equality'],
  ['<<', 'beside'],
  ['>>', 'beside'],
  ['&<', 'beside'],
  ['&>', 'beside'],
  ['-|-', 'beside'],
  // Containment or equality of inet values.
  ['<<=', 'equality'],
  ['>>=', 'equality'],
  ['+', 'shift'],
  ['-', 'shift'],
  ['*', 'number'],
  ['/', 'number'],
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

const STRING_CASTS: ReadonlySet<string> = new Set(['text', 'varchar', 'bpchar']);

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
  readonly elementCast: SqlType | undefined;
}

/** The `ARRAY[...]` an operand is, possibly under casts. */
function arrayIn(node: AstNode | undefined): ArrayOperand | undefined {
  if (node?.is('TypeCast')) {
    const inner = arrayIn(node.node('arg'));
    const type = castOf(node);
    const elementCast = type?.isArray ? { type: type.type, isArray: false } : undefined;
    return inner && { elements: inner.elements, elementCast: inner.elementCast ?? elementCast };
  }
  return node?.is('A_ArrayExpr') ? { elements: node.nodes('elements'), elementCast: undefined } : undefined;
}

/** Whether an operand is a point in time with a time of day, which a number cannot be added to. */
function isInstant(node: AstNode | undefined): boolean {
  const type = scalarTypeOf(node);
  return type === 'timestamp' || type === 'timestamptz';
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
  if (name === '<@') {
    return [use, 'container'];
  }
  if (name === '@>') {
    return ['container', use];
  }
  if (name !== '+' && name !== '-') {
    return [use, use];
  }
  if (isUncastParameter(left) && isUncastParameter(right)) {
    return ['pairedShift', 'pairedShift'];
  }
  // What a column is subtracted from is a value like the column's.
  const fromColumn = name === '-' && parameterIn(left) !== undefined && right?.is('ColumnRef') === true;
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
    if (!inner || inner.cast) {
      return inner;
    }
    // The typed-literal form is the only cast the parser gives no location.
    const typedLiteral = node.number('location') === -1;
    return { location: inner.location, cast: castOf(node), ...(typedLiteral && { typedLiteral }) };
  }
  if (node?.is('CollateClause')) {
    return parameterIn(node.node('arg'));
  }
  if (node && isPatternWrapper(node)) {
    return parameterIn(node.nodes('args')[0]);
  }
  return node?.is('ParamRef') ? { location: node.number('location') ?? 0, cast: undefined } : undefined;
}

function isUncastParameter(node: AstNode | undefined): boolean {
  const parameter = parameterIn(node);
  return parameter !== undefined && parameter.cast === undefined;
}

/** The two operands of a `-`, except a parameter an instant is taken from, which is an instant itself. */
function differenceIn(node: AstNode | undefined): readonly [AstNode, AstNode] | undefined {
  if (!node?.is('A_Expr') || node.string('kind') !== 'AEXPR_OP' || node.strings('name').at(-1) !== '-') {
    return undefined;
  }
  const left = node.node('lexpr');
  const right = node.node('rexpr');
  return left && right && !(parameterIn(left) && isInstant(right)) ? [left, right] : undefined;
}

/** The operand a cast to a string type is around. */
function uncastString(node: AstNode | undefined): AstNode | undefined {
  if (!node?.is('TypeCast')) {
    return undefined;
  }
  const type = castOf(node);
  return type && !type.isArray && STRING_CASTS.has(type.type) ? node.node('arg') : undefined;
}

/** Whether no value branch has a type: each is NULL or a parameter without a cast. */
function allUntyped(branches: readonly AstNode[]): boolean {
  return branches.every((node) => isNull(node) || isUncastParameter(node));
}

/**
 * The parameters of one statement. The node that says how a parameter is used (a comparison, a condition, a CASE or
 * COALESCE, an UPDATE SET, LIMIT or OFFSET) is above it in the tree, so it records the parameter first. A cast or
 * parameter that no such node claimed is recorded as `other`.
 */
export class ParameterUses {
  /** By location. */
  readonly found = new Map<number, FoundParameter>();
  /**
   * By the scopes of a level, which alone decide what a name means there, then by the written name. Following a column
   * through derived tables costs as much as they are large, and many parameters can be compared with one column.
   */
  private readonly compared = new WeakMap<Level['scopes'], Map<string, ComparedColumn | undefined>>();

  /** Records what `node` says about the parameters under it. */
  claim(node: AstNode, level: Level): void {
    this.recordAll([node.node('whereClause'), node.node('havingClause')], 'condition', level);
    if (node.is('A_Expr')) {
      this.comparison(node, level);
    } else if (node.is('BooleanTest')) {
      this.record({ node: node.node('arg'), use: 'condition' }, level);
    } else if (node.is('NullTest')) {
      this.record({ node: node.node('arg'), use: 'nullTest' }, level);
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
      this.record({ node: node.node('quals'), use: 'condition' }, level);
    } else if (node.is('BoolExpr')) {
      this.recordAll(node.nodes('args'), 'condition', level);
    } else if (node.is('SortBy')) {
      this.record({ node: node.node('node'), use: 'key' }, level);
    } else if (node.is('FuncCall')) {
      this.record({ node: node.node('agg_filter'), use: 'condition' }, level);
      this.fieldArguments(node, level);
      if (isPatternWrapper(node)) {
        this.record({ node: node.nodes('args')[1], use: 'escape' }, level);
      }
    } else if (node.is('UpdateStmt') || node.is('OnConflictClause')) {
      this.assignments(node);
    } else if (node.is('TypeCast') || node.is('ParamRef')) {
      this.record({ node, use: 'other' }, level);
    }
  }

  /** The values a SET list assigns to its columns. */
  private assignments(node: AstNode): void {
    for (const target of node.nodes('targetList')) {
      const name = target.string('name');
      const compared = name === undefined ? undefined : { name, references: [] };
      this.add(parameterIn(target.node('val')), { use: 'equality' }, compared, undefined);
    }
  }

  /** The arguments of a built-in call whose use the function says: a field, a time zone, the time it converts or a number. */
  private fieldArguments(call: AstNode, level: Level): void {
    const name = builtInName(call);
    const args = call.nodes('args');
    if (name === 'date_trunc' || name === 'date_part' || name === 'extract') {
      this.record({ node: args[0], use: 'unit' }, level);
    } else if (name === 'timezone' && args.length === 2) {
      // `x AT LOCAL` is `timezone(x)`, whose only argument is no zone.
      this.record({ node: args[0], use: 'zone' }, level);
      this.record({ node: args[1], use: 'instant' }, level);
    } else if (name === 'to_number' || name === 'pg_size_bytes') {
      this.recordAll(args, 'numeral', level);
    }
  }

  private selectClauses(select: AstNode, level: Level): void {
    this.record({ node: select.node('limitCount'), use: 'limit' }, level);
    this.record({ node: select.node('limitOffset'), use: 'offset' }, level);
    this.recordAll([...select.nodes('groupClause'), ...select.nodes('distinctClause')], 'key', level);
  }

  /** A RANGE offset is a distance in the ORDER BY column; ROWS and GROUPS offsets are counts. */
  private windowFrame(window: AstNode, level: Level): void {
    const order = window.nodes('orderClause');
    // oxlint-disable-next-line no-bitwise -- frameOptions is a bit set
    const isRange = ((window.number('frameOptions') ?? 0) & FRAMEOPTION_RANGE) !== 0;
    const column = isRange && order.length === 1 ? order[0]?.node('node') : undefined;
    let use: ParameterUseKind = column ? 'distance' : 'number';
    const castType = column?.is('TypeCast') ? scalarTypeOf(column) : undefined;
    if (castType !== undefined && differsByInterval(castType)) {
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
      this.operator(node, level);
    } else if (kind === 'AEXPR_IN') {
      for (const item of items) {
        this.pair({ node: left, use: 'equality' }, { node: item, use: 'equality' }, level);
      }
    } else if (kind.includes('BETWEEN')) {
      this.between(left, items, level);
    } else if (kind === 'AEXPR_OP_ANY' || kind === 'AEXPR_OP_ALL') {
      const array = arrayIn(right);
      if (array) {
        const use = useOfOperator(node.strings('name'));
        for (const element of array.elements) {
          this.pair({ node: left, use }, { node: element, use, elementCast: array.elementCast }, level);
        }
      } else {
        this.record({ node: right, use: 'array' }, level, left);
        this.record({ node: left, use: 'element' }, level, right);
      }
    } else {
      const use = PAIRED_KIND_USES.get(kind);
      if (use) {
        this.pair({ node: left, use }, { node: right, use }, level);
      }
    }
  }

  private operator(node: AstNode, level: Level): void {
    const names = node.strings('name');
    const left = node.node('lexpr');
    const right = node.node('rexpr');
    const leftArray = arrayIn(left);
    const array = leftArray ?? arrayIn(right);
    if (array && ARRAY_OPERATORS.has(names.at(-1) ?? '')) {
      const beside = leftArray ? right : left;
      for (const element of array.elements) {
        this.record({ node: element, use: 'element', elementCast: array.elementCast }, level, beside);
      }
      this.record({ node: beside, use: 'array' }, level);
      return;
    }
    const [leftUse, rightUse] = operandUses(names, left, right);
    const operatorLocation = node.number('location');
    this.pair({ node: left, use: leftUse, operatorLocation }, { node: right, use: rightUse, operatorLocation }, level);
  }

  /** Records the bounds of a BETWEEN, and the value they bound when that is the parameter. */
  private between(value: AstNode | undefined, bounds: readonly AstNode[], level: Level): void {
    const [lower, upper] = bounds;
    const typed = bounds.find((bound) => columnIn(bound)) ?? bounds.find((bound) => typeOf(bound));
    const bounded: Side = { node: value, use: 'range' };
    this.record(bounded, level, typed);
    this.pair(bounded, { node: lower, use: 'lower' }, level);
    this.pair(bounded, { node: upper, use: 'upper' }, level);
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
      this.record({ node: item, use }, inner, targets[index]);
      this.record({ node: targets[index], use }, level, item);
    }
    for (const row of select.nodes('valuesLists')) {
      const values = row.is('List') ? row.nodes('items') : [];
      for (const [index, value] of values.entries()) {
        this.record({ node: value, use }, level, items[index]);
      }
    }
  }

  private caseExpr(node: AstNode, level: Level): void {
    const value = node.node('arg');
    const whens = node.nodes('args');
    // `CASE x WHEN y` compares x with each y; without x, each WHEN is a condition.
    for (const when of whens) {
      if (value) {
        this.pair({ node: value, use: 'equality' }, { node: when.node('expr'), use: 'equality' }, level);
      } else {
        this.record({ node: when.node('expr'), use: 'condition' }, level);
      }
    }
    this.branches(resultsOf(node) ?? [], level, 'number');
  }

  /** Records the parameters among value branches; `alone` is their use when no branch has a type. */
  private branches(nodes: readonly AstNode[], level: Level, alone: ParameterUseKind): void {
    this.recordAll(nodes, allUntyped(nodes) ? alone : 'untyped', level);
  }

  /** Records two compared operands, either of which may be the parameter; rows are compared by position. */
  private pair(left: Side, right: Side, level: Level): void {
    if (left.node?.is('RowExpr') && right.node?.is('RowExpr')) {
      const others = right.node.nodes('args');
      for (const [index, item] of left.node.nodes('args').entries()) {
        this.pair({ node: item, use: left.use }, { node: others[index], use: right.use }, level);
      }
      return;
    }
    this.side(left, right.node, level);
    this.side(right, left.node, level);
  }

  /**
   * Records one compared operand. A difference compared with an interval is between two values of one type. Beside a
   * column, the parameters of a CASE, COALESCE, GREATEST or LEAST whose only typed results lead to a column are compared
   * with the other column one by one.
   */
  private side(operand: Side, other: AstNode | undefined, level: Level): void {
    const difference = isComparisonUse(operand.use) && isInterval(other) ? differenceIn(operand.node) : undefined;
    if (difference) {
      const [left, right] = difference;
      this.pair({ node: left, use: 'equality' }, { node: right, use: 'equality' }, level);
      return;
    }
    const results = operand.node && resultsOf(operand.node);
    if (results && columnIn(other) && allUntyped(results.filter((result) => !columnIn(result)))) {
      this.recordAll(results, operand.use, level, other);
    } else {
      this.record(operand, level, other);
    }
  }

  private recordAll(
    operands: readonly (AstNode | undefined)[],
    use: ParameterUseKind,
    level: Level,
    column?: AstNode
  ): void {
    for (const operand of operands) {
      this.record({ node: operand, use }, level, column);
    }
  }

  /**
   * Records the parameter `operand` is, if it is one. `other` is the operand it goes with, which counts when it stands for
   * a column of `level` (`columnIn`) or its syntax gives a type (`typeOf`).
   */
  private record(operand: Side, level: Level, other?: AstNode): void {
    const parameter = parameterIn(operand.node);
    if (!parameter) {
      return;
    }
    // A column cast to a string still gives its values, written as text.
    const column = columnIn(other) ?? columnIn(uncastString(other));
    this.add(parameter, operand, column && this.comparedColumn(column, level), typeOf(other));
  }

  private comparedColumn(column: AstNode, level: Level): ComparedColumn | undefined {
    let byName = this.compared.get(level.scopes);
    if (!byName) {
      byName = new Map();
      this.compared.set(level.scopes, byName);
    }
    const name = JSON.stringify(column.fields.fields);
    if (!byName.has(name)) {
      byName.set(name, comparedColumnAt(column, level));
    }
    return byName.get(name);
  }

  /**
   * Records `parameter` unless it is recorded yet. `cast` is that of the other operand. The first record wins: the outer
   * node is walked first, and an ORDER BY alias walks its target a second time.
   */
  private add(
    parameter: Operand | undefined,
    { use, elementCast, operatorLocation }: Pick<Side, 'use' | 'elementCast' | 'operatorLocation'>,
    compared: ComparedColumn | undefined,
    cast: ParameterUse['cast']
  ): void {
    if (!parameter || this.found.has(parameter.location)) {
      return;
    }
    let refusalLocation: number | undefined;
    if (use === 'shift') {
      refusalLocation = operatorLocation;
    } else if (use === 'distance') {
      refusalLocation = parameter.location;
    }
    this.found.set(parameter.location, {
      location: parameter.location,
      cast: parameter.cast ?? elementCast ?? (takesOperandType(use) ? cast : undefined),
      ...(parameter.typedLiteral && { typedLiteral: true }),
      use,
      column: compared,
      ...(refusalLocation !== undefined && { refusalLocation }),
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
  { location, use, column, cast, typedLiteral, refusalLocation }: FoundParameter,
  owners: ReadonlyMap<ColumnReference, readonly string[]>
): ParameterUse {
  const placed = column && placedColumn(column, owners);
  const computedType = !placed && takesOperandType(use) ? column?.computed?.type : undefined;
  const type = cast ?? computedType;
  return {
    location,
    use,
    ...(placed && { column: placed }),
    ...(type && { cast: type }),
    ...(typedLiteral && { typedLiteral }),
    ...(refusalLocation !== undefined && { refusalLocation }),
  };
}
