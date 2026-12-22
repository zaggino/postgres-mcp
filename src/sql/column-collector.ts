import type { CandidateScope, CatalogColumns, ColumnReference } from './catalog-columns.ts';
import { writtenTableName } from './catalog-columns.ts';
import type { AstNode } from './pg-ast.ts';

/** A table in a FROM clause: how it was written, and the alias that hides its name, if any. */
interface TableEntry {
  readonly schema: string | undefined;
  readonly relname: string;
  /** `writtenTableName` of the schema and relname: the table's key until the catalog gives its canonical name. */
  readonly written: string;
  readonly alias: string | undefined;
}

/** The tables a query level reads. */
interface Scope {
  readonly entries: readonly TableEntry[];
  /** The tables an unqualified column of this level can belong to, and whether something else could produce it. */
  readonly candidate: CandidateScope;
  /** Derived-table aliases and CTE names (and aliases of CTEs and other FROM items that are no table) in this scope. */
  readonly derived: ReadonlySet<string>;
}

/** The CTE names a WITH clause defines. */
function cteNamesOf(withClause: AstNode | undefined): string[] {
  return withClause?.nodes('ctes').flatMap((cte) => cte.string('ctename') ?? []) ?? [];
}

/** Whether a RangeVar reads a CTE rather than a table: an unqualified name of a CTE visible where it is written. */
function isCteReference(rangeVar: AstNode, ctes: ReadonlySet<string>): boolean {
  const relname = rangeVar.string('relname');
  return rangeVar.string('schemaname') === undefined && relname !== undefined && ctes.has(relname);
}

/**
 * The tables and table aliases a SelectStmt's FROM items name, in FROM order. Joins and TABLESAMPLE are entered;
 * subqueries, CTEs and functions are not: they name no table of this level. `ctes` are the CTE names visible there.
 * A `setOperation` scope is opaque from the start: its names are the output columns of its arms.
 */
function scopeOf(fromItems: readonly AstNode[], ctes: ReadonlySet<string>, setOperation = false): Scope {
  let opaque = setOperation;
  const derived = new Set<string>();
  const entries: TableEntry[] = [];
  const add = (item: AstNode | undefined): void => {
    if (item === undefined) {
      return;
    }
    const alias = item.node('alias');
    const aliasname = alias?.string('aliasname');
    const relname = item.string('relname');
    if (alias && alias.nodes('colnames').length > 0) {
      // Column aliases rename the item's columns, so a name of this level may be one the catalog does not show.
      opaque = true;
    }
    if (item.is('JoinExpr')) {
      add(item.node('larg'));
      add(item.node('rarg'));
    } else if (item.is('RangeTableSample')) {
      add(item.node('relation'));
    } else if (item.is('RangeVar') && relname !== undefined && !isCteReference(item, ctes)) {
      const schema = item.string('schemaname');
      const written = writtenTableName(schema, relname);
      entries.push({ schema, relname, written, alias: aliasname });
    } else {
      // A CTE reference, a subquery, a function or a table function: its columns come from elsewhere.
      opaque = true;
      if (item.is('RangeVar') && relname !== undefined) {
        derived.add(relname);
      }
      if (aliasname !== undefined) {
        derived.add(aliasname);
      }
    }
  };
  for (const item of fromItems) {
    add(item);
  }
  return {
    entries,
    candidate: { tables: [...new Set(entries.map((entry) => entry.written))], opaque },
    derived,
  };
}

/**
 * The written name of the table a column qualifier names (`t` for `t.col`, `s` and `t` for `s.t.col`): the innermost
 * scope of `scopes` (innermost last) that has it decides, so a correlated reference reaches the enclosing query's
 * table. `t` is a table alias, else an unaliased table of the level whose relname is `t`, whether or not its FROM item
 * names a schema (Postgres accepts `orders.col` for `FROM public.orders`, and hides an aliased table's name behind its
 * alias). `s.t` is an unaliased table written with exactly that schema and relname; an unqualified FROM item `t` is not
 * matched, although Postgres accepts `s.t.col` for it when `t` resolves into `s`, because that needs the catalog.
 * Undefined for a derived-table or CTE name, whose columns are collected in its own subquery's scope, and for a
 * qualifier no scope knows.
 */
function tableForQualifier(scopes: readonly Scope[], relname: string, schema?: string): string | undefined {
  for (const scope of scopes.toReversed()) {
    if (schema === undefined) {
      const table =
        scope.entries.find((entry) => entry.alias === relname) ??
        scope.entries.find((entry) => entry.alias === undefined && entry.relname === relname);
      if (table) {
        return table.written;
      }
      if (scope.derived.has(relname)) {
        return undefined;
      }
    } else {
      const table = scope.entries.find(
        (entry) => entry.alias === undefined && entry.schema === schema && entry.relname === relname
      );
      if (table) {
        return table.written;
      }
    }
  }
  return undefined;
}

/**
 * What a statement does with a column, strongest first. `equality`: a WHERE, JOIN or HAVING condition compares it for
 * equality (`comparesForEquality`), so an index can lead with it. `filter`: such a condition reads it some other way.
 * `sort`: ORDER BY reads it. `used`: the statement reads it elsewhere.
 */
export type ColumnRole = 'equality' | 'filter' | 'sort' | 'used';

const ROLE_RANKS: Readonly<Record<ColumnRole, number>> = { equality: 0, filter: 1, sort: 2, used: 3 };

/** Negative when `a` is the stronger role, positive when `b` is. */
export function compareRoles(a: ColumnRole, b: ColumnRole): number {
  return ROLE_RANKS[a] - ROLE_RANKS[b];
}

/**
 * What the statement does with a parameter. `lower` and `upper` are the bounds of a BETWEEN, `array` is the list of an
 * `ANY` or `ALL`, `element` is compared with the elements of an array column, `shift` is added or subtracted, `number`
 * is always a plain number, `untyped` takes its type from a sibling branch of a CASE or COALESCE, and `other` covers
 * every use that says nothing more about the value.
 */
export type ParameterRole =
  | 'equality'
  | 'range'
  | 'lower'
  | 'upper'
  | 'pattern'
  | 'array'
  | 'element'
  | 'shift'
  | 'number'
  | 'untyped'
  | 'limit'
  | 'offset'
  | 'other';

/** One `$n` as written in the statement. */
export interface ParameterUse {
  /** `ParamRef.location`: a UTF-8 byte offset into the SQL. */
  readonly location: number;
  readonly use: ParameterRole;
  /** The column the parameter is compared with or assigned to; `table` is set when the column can be placed. */
  readonly column?: { readonly name: string; readonly table?: string };
  /**
   * The innermost cast around the parameter, an array type ending in `[]`; `literal` marks the typed-literal form
   * (`interval $1`).
   */
  readonly cast?: { readonly type: string; readonly literal: boolean };
}

/** The columns and parameters a statement uses, with unqualified columns placed by the catalog. */
export interface ColumnUsage {
  /** Table, then column, to the strongest role the statement gives it. */
  readonly columns: ReadonlyMap<string, ReadonlyMap<string, ColumnRole>>;
  /** One entry per parameter location, in ascending location. */
  readonly parameters: readonly ParameterUse[];
}

/** A column reference and the role of the place it was found in. */
interface Found {
  readonly reference: ColumnReference;
  readonly role: ColumnRole;
}

/** The column a parameter goes with. `scoped` marks one written inside a SelectStmt. */
interface ComparedColumn {
  readonly name: string;
  readonly reference?: ColumnReference | undefined;
  readonly scoped?: boolean;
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

/** The columns and parameters of one statement, collected in one walk and resolved through `catalog`. */
export async function collectColumns(stmt: AstNode, catalog: CatalogColumns): Promise<ColumnUsage> {
  const walk = new ColumnWalk();
  walk.statement(stmt);
  // Qualified references go first. The order of the tables is the order of the advisor's candidates.
  const found = walk.found.toSorted((a, b) => Number('scopes' in a.reference) - Number('scopes' in b.reference));
  const parameters = [...walk.parameters.values()].toSorted((a, b) => a.location - b.location);
  // Resolved in the same call, after the column references, which alone make up `columns`.
  const compared = parameters.flatMap((parameter) => parameter.column?.reference ?? []);
  const owners = await catalog.resolve([...found.map(({ reference }) => reference), ...compared]);
  const columns = new Map<string, Map<string, ColumnRole>>();
  for (const { reference, role } of found) {
    for (const table of owners.get(reference) ?? []) {
      let roles = columns.get(table);
      if (!roles) {
        roles = new Map();
        columns.set(table, roles);
      }
      const current = roles.get(reference.column);
      if (current === undefined || compareRoles(role, current) < 0) {
        roles.set(reference.column, role);
      }
    }
  }
  return { columns, parameters: parameters.map((parameter) => parameterUse(parameter, owners, columns)) };
}

/**
 * The table of a compared column: the one that owns its reference. A column of a query that no table of its level owns,
 * an output column of a FROM subquery or CTE say, usually keeps the name of the column behind it, so it gets the first
 * table of `columns` that has that name.
 */
function tableOf(
  { name, reference, scoped }: ComparedColumn,
  owners: ReadonlyMap<ColumnReference, readonly string[]>,
  columns: ColumnUsage['columns']
): string | undefined {
  const owner = reference && owners.get(reference)?.[0];
  if (owner !== undefined || !scoped) {
    return owner;
  }
  return [...columns].find(([, roles]) => roles.has(name))?.[0];
}

/** A found parameter as reported, its column carrying the table it is placed in. */
function parameterUse(
  { location, use, column, cast }: FoundParameter,
  owners: ReadonlyMap<ColumnReference, readonly string[]>,
  columns: ColumnUsage['columns']
): ParameterUse {
  const table = column && tableOf(column, owners, columns);
  return {
    location,
    use,
    ...(column && { column: { name: column.name, ...(table !== undefined && { table }) } }),
    ...(cast && { cast }),
  };
}

/** The relnames of the tables a statement reads, without the references to a CTE visible where they are written. */
export function tablesRead(stmt: AstNode): ReadonlySet<string> {
  const walk = new ColumnWalk();
  walk.statement(stmt);
  return walk.tables;
}

/** Where a walk is: the scopes of the query levels around it (innermost last) and the CTE names visible there. */
interface Level {
  readonly ctes: ReadonlySet<string>;
  readonly scopes: readonly Scope[];
}

/** A node to walk: its level and the role of the column references in it, undefined when they are not collected. */
interface Step {
  readonly level: Level;
  readonly node: AstNode;
  readonly role: ColumnRole | undefined;
}

const OUTSIDE: Level = { scopes: [], ctes: new Set() };

/**
 * The level a SelectStmt opens inside `outer`, and the one beside it: set-operation arms, VALUES and LIMIT see its
 * CTEs but not its FROM, and so do the subqueries in its FROM that are not LATERAL.
 */
function levelsOf(select: AstNode, outer: Level): { readonly level: Level; readonly beside: Level } {
  const own = cteNamesOf(select.node('withClause'));
  const ctes = own.length === 0 ? outer.ctes : new Set([...outer.ctes, ...own]);
  const setOperation = (select.string('op') ?? 'SETOP_NONE') !== 'SETOP_NONE';
  const scope = scopeOf(select.nodes('fromClause'), ctes, setOperation);
  return { level: { scopes: [...outer.scopes, scope], ctes }, beside: { scopes: outer.scopes, ctes } };
}

/** The fields of a SelectStmt besides its clauses: only the subqueries in them are walked. */
const NESTED_ONLY_FIELDS: ReadonlySet<string> = new Set([
  'valuesLists',
  'limitOffset',
  'limitCount',
  'withClause',
  'larg',
  'rarg',
]);

/**
 * Whether a node compares its operands for equality: `=`, `IN` or `= ANY`, over a list, an array or a subquery. Every
 * column operand counts, those of an IN list included (`a IN (b, c)` compares `b` and `c` with `a`).
 */
function comparesForEquality(node: AstNode): boolean {
  if (node.is('SubLink')) {
    const operator = node.strings('operName').at(-1);
    return node.string('subLinkType') === 'ANY_SUBLINK' && (operator === undefined || operator === '=');
  }
  const kind = node.string('kind');
  return (
    node.is('A_Expr') &&
    (kind === 'AEXPR_OP' || kind === 'AEXPR_IN' || kind === 'AEXPR_OP_ANY') &&
    node.strings('name').at(-1) === '='
  );
}

/** One step per node of `nodes`, skipping absent ones. */
function stepsAt(level: Level, nodes: readonly (AstNode | undefined)[], role: ColumnRole | undefined): Step[] {
  return nodes.flatMap((node) => (node ? [{ node, level, role }] : []));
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
  ['%', 'number'],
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

/** The functions the grammar wraps a LIKE or SIMILAR TO pattern in; the pattern is the first argument. */
const PATTERN_WRAPPERS: ReadonlySet<string> = new Set(['like_escape', 'similar_to_escape']);

/** The `ARRAY[...]` an operand is, possibly under casts. */
function arrayIn(node: AstNode | undefined): AstNode | undefined {
  if (node?.is('TypeCast')) {
    return arrayIn(node.node('arg'));
  }
  return node?.is('A_ArrayExpr') ? node : undefined;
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

/** The parameter an operand is, possibly under casts or the function around a pattern, with its innermost cast. */
function parameterIn(node: AstNode | undefined): Operand | undefined {
  if (node?.is('TypeCast')) {
    const inner = parameterIn(node.node('arg'));
    return inner && { location: inner.location, cast: inner.cast ?? castOf(node) };
  }
  if (node?.is('FuncCall') && PATTERN_WRAPPERS.has(node.strings('funcname').at(-1) ?? '')) {
    return parameterIn(node.nodes('args')[0]);
  }
  return node?.is('ParamRef') ? { location: node.number('location') ?? 0, cast: undefined } : undefined;
}

/**
 * The column a ColumnRef names at `level`, or undefined for a star. It has no reference outside every SelectStmt, nor
 * for a qualifier no scope knows.
 */
function columnAt(node: AstNode, level: Level): ComparedColumn | undefined {
  const fields = node.nodes('fields').map((field) => (field.is('String') ? (field.string('sval') ?? '') : '*'));
  const name = fields.at(-1);
  if (name === undefined || fields.includes('*')) {
    return undefined;
  }
  if (level.scopes.length === 0) {
    return { name };
  }
  if (fields.length === 1) {
    const scopes = level.scopes.toReversed().map((levelScope) => levelScope.candidate);
    return { name, scoped: true, reference: { column: name, scopes } };
  }
  // Qualified column (u.name, or s.t.name), possibly of an enclosing query (a correlated reference).
  const relname = fields.length <= 3 ? fields.at(-2) : undefined;
  const schema = fields.length === 3 ? fields.at(-3) : undefined;
  const table = relname === undefined ? undefined : tableForQualifier(level.scopes, relname, schema);
  return { name, scoped: true, reference: table === undefined ? undefined : { column: name, table } };
}

/** Whether a node is the constant NULL, which has no type of its own. */
function isNull(node: AstNode): boolean {
  return node.is('A_Const') && node.fields.isnull === true;
}

/** The name a ColumnRef gives when it is a single name, as a target-list alias in ORDER BY would be. */
function singleName(node: AstNode | undefined): string | undefined {
  const fields = node?.is('ColumnRef') ? node.nodes('fields') : [];
  return fields.length === 1 ? fields[0]?.string('sval') : undefined;
}

/** The position an integer constant gives, as an ORDER BY item would; undefined for anything else. */
function position(node: AstNode | undefined): number | undefined {
  const value = node?.is('A_Const') ? node.node('ival')?.number('ival') : undefined;
  return value !== undefined && value > 0 ? value : undefined;
}

/**
 * The expression of the select-list entry at a 1-based `index`. Undefined when there is none, or when a star comes
 * at or before it: a star stands for as many columns as its tables have, which only the catalog knows.
 */
function targetAt(targets: readonly AstNode[], index: number | undefined): AstNode | undefined {
  if (index === undefined) {
    return undefined;
  }
  const upTo = targets.slice(0, index).map((target) => target.node('val'));
  return upTo.length === index && !upTo.some(isStar) ? upTo.at(-1) : undefined;
}

/** Whether a select-list expression is a star: `*`, `t.*` or `(expr).*`. */
function isStar(value: AstNode | undefined): boolean {
  if (value?.is('ColumnRef')) {
    return value.nodes('fields').some((part) => part.is('A_Star'));
  }
  return value?.is('A_Indirection') === true && value.nodes('indirection').some((part) => part.is('A_Star'));
}

/**
 * One recursive walk over a statement. Each SelectStmt is walked once, with the scopes of the levels around it; the
 * columns of its WHERE, JOIN and HAVING are filters, those of ORDER BY sort, and those of its select list, other FROM
 * content, GROUP BY, DISTINCT and WINDOW are used (`ColumnRole`). A column a filter compares for equality
 * (`comparesForEquality`) is an equality. A target-list alias or position is resolved only in its own level's
 * ORDER BY and DISTINCT ON, as Postgres does; everywhere else a single name is an input column.
 *
 * Every ParamRef reached is recorded once. The node that says how a parameter is used (a comparison, a CASE or
 * COALESCE, an UPDATE SET, LIMIT or OFFSET) is above it in the tree, so it records the parameter first. A cast or
 * parameter that no such node claimed is recorded as `other`.
 */
class ColumnWalk {
  readonly found: Found[] = [];
  readonly tables = new Set<string>();
  /** By location. */
  readonly parameters = new Map<number, FoundParameter>();

  /** Walks a statement; one that is no SelectStmt contributes the SelectStmts inside it. */
  statement(stmt: AstNode): void {
    this.walk({ node: stmt, level: OUTSIDE, role: undefined });
  }

  /** Walks each step in order. */
  private walkAll(steps: readonly Step[]): void {
    for (const step of steps) {
      this.walk(step);
    }
  }

  /** Walks a node, walking each SelectStmt reached as a query level inside the step's level. */
  private walk(step: Step): void {
    const { node, role } = step;
    this.claim(node, step.level);
    if (node.is('SelectStmt')) {
      this.select(node, step.level);
    } else if (node.is('ColumnRef')) {
      this.columnRef(node, step.level, role);
    } else if (node.is('RangeVar')) {
      this.rangeVar(node, step.level);
    } else if (role === 'filter' && comparesForEquality(node)) {
      // Only a column that is itself an operand is compared for equality, not one inside an operand's expression.
      for (const child of node.children()) {
        this.walk({ ...step, node: child, role: child.is('ColumnRef') ? 'equality' : role });
      }
    } else if (node.is('WithClause')) {
      // A CTE body sees the levels around the WITH; in a non-recursive WITH, only the CTEs defined before it.
      const ctes = node.nodes('ctes');
      const names = cteNamesOf(node);
      const recursive = node.fields.recursive === true;
      for (const [index, cte] of ctes.entries()) {
        const visible = new Set([...step.level.ctes, ...(recursive ? names : names.slice(0, index))]);
        this.walk({ ...step, node: cte, level: { ...step.level, ctes: visible } });
      }
    } else {
      // A WITH on a data-modifying statement makes its CTEs visible to the whole statement but its own WITH clause.
      const own = cteNamesOf(node.node('withClause'));
      const inner: Level =
        own.length === 0 ? step.level : { ...step.level, ctes: new Set([...step.level.ctes, ...own]) };
      for (const child of node.children()) {
        this.walk({ ...step, node: child, level: child.is('WithClause') ? step.level : inner });
      }
    }
  }

  /** Walks the clauses of a SelectStmt, then its other fields, which only subqueries can be in. */
  private select(select: AstNode, outer: Level): void {
    const { level, beside } = levelsOf(select, outer);
    this.record(select.node('limitCount'), 'limit', level);
    this.record(select.node('limitOffset'), 'offset', level);
    const fromItems = select.nodes('fromClause');
    const walk = (nodes: readonly (AstNode | undefined)[], role: ColumnRole): void => {
      this.walkAll(stepsAt(level, nodes, role));
    };

    const targets = select.nodes('targetList');
    const aliases = new Map<string, AstNode>();
    for (const target of targets) {
      const name = target.string('name');
      const expression = target.node('val');
      if (name && expression) {
        aliases.set(name, expression);
      }
      walk([expression], 'used');
    }
    // ORDER BY and DISTINCT ON read a single name as the output column of that name first, and an integer as the
    // output column at that position: its expression counts.
    const outputFirst = (node: AstNode | undefined): AstNode | undefined => {
      const name = singleName(node);
      const named = name === undefined ? undefined : aliases.get(name);
      return named ?? targetAt(targets, position(node)) ?? node;
    };
    walk([select.node('whereClause')], 'filter');
    for (const [index, item] of fromItems.entries()) {
      this.fromItem(item, level, beside, fromItems.slice(0, index));
    }
    walk(select.nodes('groupClause'), 'used');
    walk(select.nodes('distinctClause').map(outputFirst), 'used');
    walk(select.nodes('windowClause'), 'used');
    walk([select.node('havingClause')], 'filter');
    walk(
      select.nodes('sortClause').map((sortItem) => outputFirst(sortItem.node('node'))),
      'sort'
    );

    // The WITH clause sees the CTEs around it (the walk adds its own per CTE body).
    for (const field of Object.keys(select.fields)) {
      if (NESTED_ONLY_FIELDS.has(field)) {
        // `operand` gives one node, a list of nodes or nothing; the steps want a list.
        const nodes = [select.operand(field) ?? []].flat();
        this.walkAll(stepsAt(field === 'withClause' ? outer : beside, nodes, undefined));
      }
    }
  }

  /**
   * A FROM item of `level`, after the FROM items `before` it. The ON condition of a join is a filter; the joined items
   * are not. As in Postgres, a subquery not marked LATERAL sees the levels around this one but none of
   * its sibling FROM items, and a LATERAL one sees the FROM items before it.
   */
  private fromItem(item: AstNode, level: Level, beside: Level, before: readonly AstNode[]): void {
    if (item.is('JoinExpr')) {
      const left = item.node('larg');
      const right = item.node('rarg');
      if (left) {
        this.fromItem(left, level, beside, before);
      }
      if (right) {
        this.fromItem(right, level, beside, left ? [...before, left] : before);
      }
      this.walkAll(stepsAt(level, [item.node('quals')], 'filter'));
    } else if (item.is('RangeSubselect') && item.fields.lateral !== true) {
      this.walk({ node: item, level: beside, role: 'used' });
    } else {
      // A function in FROM sees the items before it whether or not it is marked LATERAL.
      const lateral: Level = { scopes: [...beside.scopes, scopeOf(before, level.ctes)], ctes: level.ctes };
      this.walk({ node: item, level: lateral, role: 'used' });
    }
  }

  /**
   * A column reference. A single name is placed by the catalog among the tables of its level, or of the innermost level
   * around it that has the column.
   */
  private columnRef(node: AstNode, level: Level, role: ColumnRole | undefined): void {
    // A column outside every SelectStmt (in an UPDATE, say) is not collected.
    const reference = columnAt(node, level)?.reference;
    if (role !== undefined && reference) {
      this.found.push({ reference, role });
    }
  }

  /** Records the table a RangeVar names, unless it reads a CTE. */
  private rangeVar(node: AstNode, level: Level): void {
    const relname = node.string('relname');
    if (relname !== undefined && !isCteReference(node, level.ctes)) {
      this.tables.add(relname);
    }
  }

  /** Records what `node` says about the parameters under it. */
  private claim(node: AstNode, level: Level): void {
    if (node.is('A_Expr')) {
      this.comparison(node, level);
    } else if (node.is('SubLink')) {
      this.subLink(node, level);
    } else if (node.is('CaseExpr')) {
      this.caseExpr(node, level);
    } else if (node.is('CoalesceExpr')) {
      this.branches(node.nodes('args'), level, 'other');
    } else if (node.is('UpdateStmt')) {
      for (const target of node.nodes('targetList')) {
        this.record(target.node('val'), 'equality', level, target.string('name'));
      }
    } else if (node.is('TypeCast') || node.is('ParamRef')) {
      this.record(node, 'other', level);
    }
  }

  private comparison(node: AstNode, level: Level): void {
    const kind = node.string('kind') ?? '';
    const left = node.node('lexpr');
    const right = node.node('rexpr');
    const items = right?.is('List') ? right.nodes('items') : [];
    if (kind === 'AEXPR_OP') {
      this.pair(left, right, level, COMPARISON_USES.get(node.strings('name').at(-1) ?? '') ?? 'other');
    } else if (kind === 'AEXPR_IN') {
      for (const item of items) {
        this.pair(left, item, level, 'equality');
      }
    } else if (kind.includes('BETWEEN')) {
      this.between(left, items, level);
    } else if (kind === 'AEXPR_OP_ANY' || kind === 'AEXPR_OP_ALL') {
      const array = arrayIn(right);
      if (array) {
        const use = COMPARISON_USES.get(node.strings('name').at(-1) ?? '') ?? 'other';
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

  /** Records the bounds of a BETWEEN, and the value they bound when that is the parameter. */
  private between(value: AstNode | undefined, bounds: readonly AstNode[], level: Level): void {
    const [lower, upper] = bounds;
    this.record(
      value,
      'range',
      level,
      bounds.find((bound) => bound.is('ColumnRef'))
    );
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
    const use = COMPARISON_USES.get(node.strings('operName').at(-1) ?? '=') ?? 'other';
    const inner = levelsOf(subselect, level).level;
    for (const [index, item] of items.entries()) {
      this.record(item, use, inner, targets[index]);
    }
  }

  private caseExpr(node: AstNode, level: Level): void {
    const value = node.node('arg');
    const whens = node.nodes('args');
    // `CASE x WHEN y` compares x with each y.
    if (value) {
      for (const when of whens) {
        this.pair(value, when.node('expr'), level, 'equality');
      }
    }
    this.branches([...whens.map((when) => when.node('result')), node.node('defresult')], level, 'number');
  }

  /** Records the parameters among value branches; `alone` is their use when no other branch has a type. */
  private branches(nodes: readonly (AstNode | undefined)[], level: Level, alone: ParameterRole): void {
    const present = nodes.filter((node) => node !== undefined);
    const use = present.every((node) => isNull(node) || parameterIn(node)) ? alone : 'untyped';
    for (const node of present) {
      this.record(node, use, level);
    }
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
    this.record(left, use, level, right);
    this.record(right, rightUse, level, left);
  }

  /**
   * Records the parameter `operand` is, if it is one that is not recorded yet. `column` is what it goes with: the other
   * operand, which counts when it is a column of `level`, or the name an UPDATE SET assigns to. The first record wins:
   * the outer node is walked first, and an ORDER BY alias walks its target a second time.
   */
  private record(operand: AstNode | undefined, use: ParameterRole, level: Level, column?: AstNode | string): void {
    const parameter = parameterIn(operand);
    if (!parameter || this.parameters.has(parameter.location)) {
      return;
    }
    let compared: ComparedColumn | undefined;
    if (typeof column === 'string') {
      compared = { name: column };
    } else if (column?.is('ColumnRef')) {
      compared = columnAt(column, level);
    }
    this.parameters.set(parameter.location, { ...parameter, use, column: compared });
  }
}
