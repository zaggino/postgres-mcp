import type { CandidateScope, CatalogColumns, ColumnReference } from './catalog-columns.ts';
import { writtenTableName } from './catalog-columns.ts';
import type { AstNode } from './pg-ast.ts';
import { Visitor } from './pg-ast.ts';

/** Extracts table aliases and names from the SQL AST. */
export class TableAliasVisitor extends Visitor {
  readonly aliases = new Map<string, string>();
  readonly tables = new Set<string>();
  /** Names that stand for a derived table or a CTE, not a table: their columns come from a subquery. */
  readonly derived = new Set<string>();
  private readonly ctes: Set<string>;

  /** `ctes` are the CTE names already visible where the walk starts. */
  constructor(ctes: ReadonlySet<string> = new Set()) {
    super();
    this.ctes = new Set(ctes);
  }

  /** Record the CTE names a SelectStmt defines, which are visible in everything below it. */
  visitSelectStmt(_ancestors: readonly AstNode[], node: AstNode): void {
    this.addCtes(node);
  }

  /** Record the CTE names of a WITH on a data-modifying statement, as for a SelectStmt. */
  visitInsertStmt(_ancestors: readonly AstNode[], node: AstNode): void {
    this.addCtes(node);
  }

  visitUpdateStmt(_ancestors: readonly AstNode[], node: AstNode): void {
    this.addCtes(node);
  }

  visitDeleteStmt(_ancestors: readonly AstNode[], node: AstNode): void {
    this.addCtes(node);
  }

  visitMergeStmt(_ancestors: readonly AstNode[], node: AstNode): void {
    this.addCtes(node);
  }

  /** Visit table references, including those in FROM clause. */
  visitRangeVar(_ancestors: readonly AstNode[], node: AstNode): void {
    const relname = node.string('relname');
    const aliasname = node.node('alias')?.string('aliasname');
    if (relname !== undefined && node.string('schemaname') === undefined && this.ctes.has(relname)) {
      this.derived.add(relname);
      if (aliasname !== undefined) {
        this.derived.add(aliasname);
      }
      return;
    }
    if (relname !== undefined) {
      this.tables.add(relname);
    }
    if (aliasname !== undefined) {
      this.aliases.set(
        aliasname,
        relname === undefined ? 'None' : writtenTableName(node.string('schemaname'), relname)
      );
    }
  }

  /** Record the alias of a subquery in FROM; it names no table. */
  visitRangeSubselect(_ancestors: readonly AstNode[], node: AstNode): void {
    const aliasname = node.node('alias')?.string('aliasname');
    if (aliasname !== undefined) {
      this.derived.add(aliasname);
    }
  }

  /** Visit both sides of JOIN expressions. */
  visitJoinExpr(_ancestors: readonly AstNode[], node: AstNode): void {
    this.visit(node.node('larg'));
    this.visit(node.node('rarg'));
  }

  private addCtes(statement: AstNode): void {
    for (const name of cteNamesOf(statement.node('withClause'))) {
      this.ctes.add(name);
    }
  }
}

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
    } else if (
      item.is('RangeVar') &&
      relname !== undefined &&
      !(item.string('schemaname') === undefined && ctes.has(relname))
    ) {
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
 * scope of `scopes` (innermost last) that has it decides, so a correlated reference reaches the enclosing query's table.
 * `t` is a table alias, else an unaliased table of the level whose relname is `t`, whether or not its FROM item names a
 * schema (Postgres accepts `orders.col` for `FROM public.orders`, and hides an aliased table's name behind its alias). `s.t` is an unaliased table written with exactly that schema
 * and relname; an unqualified FROM item `t` is not matched, although Postgres accepts `s.t.col` for it when `t` resolves
 * into `s`, because that needs the catalog. Undefined for a derived-table or CTE name, whose columns are collected in
 * its own subquery's scope, and for a qualifier no scope knows.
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
 * `ANY` or `ALL`, `element` is compared with the elements of an array column, and `other` covers every use that says nothing more about the value.
 */
export type ParameterRole =
  | 'equality'
  | 'range'
  | 'lower'
  | 'upper'
  | 'pattern'
  | 'array'
  | 'element'
  | 'arithmetic'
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
  /** The innermost cast around the parameter, an array type ending in `[]`; `literal` marks the typed-literal form (`interval $1`). */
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
type Found = ColumnReference & { readonly role: ColumnRole };

/** The column a parameter goes with: its name, and the reference the catalog places it by, if there is a scope for one. */
interface ComparedColumn {
  readonly name: string;
  readonly reference?: ColumnReference | undefined;
}

/** What a comparison or clause says about the parameter at a location, before the walk reaches the parameter. */
interface Note {
  readonly use: ParameterRole;
  /** A ColumnRef still to be read at the parameter's level, or the name an UPDATE SET assigns to. */
  readonly column?: AstNode | string | undefined;
}

/** A parameter the walk reached. */
interface FoundParameter {
  readonly location: number;
  readonly use: ParameterRole;
  readonly column: ComparedColumn | undefined;
  readonly cast: ParameterUse['cast'];
}

/** The columns and parameters of one statement, collected in one walk and resolved through `catalog`. */
export async function collectColumns(stmt: AstNode, catalog: CatalogColumns): Promise<ColumnUsage> {
  const walk = new ColumnWalk();
  walk.statement(stmt);
  // Qualified references go first. The order of the tables is the order of the advisor's candidates.
  const found = walk.found.toSorted((a, b) => Number('scopes' in a) - Number('scopes' in b));
  const parameters = [...walk.parameters.values()].toSorted((a, b) => a.location - b.location);
  // Resolved in the same call, after the column references, which alone make up `columns`.
  const compared = parameters.flatMap((parameter) => parameter.column?.reference ?? []);
  const owners = await catalog.resolve([...found, ...compared]);
  const tables = new Map(compared.map((reference, index) => [reference, owners[found.length + index]?.[0]]));
  const columns = new Map<string, Map<string, ColumnRole>>();
  for (const [index, { column, role }] of found.entries()) {
    for (const table of owners[index] ?? []) {
      let roles = columns.get(table);
      if (!roles) {
        roles = new Map();
        columns.set(table, roles);
      }
      const current = roles.get(column);
      if (current === undefined || compareRoles(role, current) < 0) {
        roles.set(column, role);
      }
    }
  }
  return { columns, parameters: parameters.map((parameter) => parameterUse(parameter, tables)) };
}

/** A found parameter as reported, its column carrying the table `tables` places it in. */
function parameterUse(
  { location, use, column, cast }: FoundParameter,
  tables: ReadonlyMap<ColumnReference, string | undefined>
): ParameterUse {
  const table = column?.reference === undefined ? undefined : tables.get(column.reference);
  return {
    location,
    use,
    ...(column && { column: { name: column.name, ...(table !== undefined && { table }) } }),
    ...(cast && { cast }),
  };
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
  ['+', 'arithmetic'],
  ['-', 'arithmetic'],
  ['*', 'arithmetic'],
  ['/', 'arithmetic'],
  ['%', 'arithmetic'],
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

/** The ParamRef an operand is, possibly under casts or the function around a pattern. */
function parameterIn(node: AstNode | undefined): AstNode | undefined {
  if (node?.is('TypeCast')) {
    return parameterIn(node.node('arg'));
  }
  if (node?.is('FuncCall') && PATTERN_WRAPPERS.has(node.strings('funcname').at(-1) ?? '')) {
    return parameterIn(node.nodes('args')[0]);
  }
  return node?.is('ParamRef') ? node : undefined;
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
    return { name, reference: { column: name, scopes } };
  }
  // Qualified column (u.name, or s.t.name), possibly of an enclosing query (a correlated reference).
  const relname = fields.length <= 3 ? fields.at(-2) : undefined;
  const schema = fields.length === 3 ? fields.at(-3) : undefined;
  const table = relname === undefined ? undefined : tableForQualifier(level.scopes, relname, schema);
  return { name, reference: table === undefined ? undefined : { column: name, table } };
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
 * Every ParamRef reached is recorded once. The node that says how a parameter is used (a comparison, an UPDATE SET,
 * LIMIT or OFFSET, a cast) is above it in the tree, so it leaves a note under the parameter's location first.
 */
class ColumnWalk {
  readonly found: Found[] = [];
  /** By location: an ORDER BY alias walks its target a second time. */
  readonly parameters = new Map<number, FoundParameter>();
  private readonly notes = new Map<number, Note>();
  private readonly casts = new Map<number, NonNullable<ParameterUse['cast']>>();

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
    this.noteParameters(node);
    if (node.is('ParamRef')) {
      this.parameter(node, step.level);
    } else if (node.is('SelectStmt')) {
      this.select(node, step.level);
    } else if (node.is('ColumnRef')) {
      this.columnRef(node, step.level, role);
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
    const own = cteNamesOf(select.node('withClause'));
    const ctes = own.length === 0 ? outer.ctes : new Set([...outer.ctes, ...own]);
    this.note(select.node('limitCount'), 'limit');
    this.note(select.node('limitOffset'), 'offset');
    const fromItems = select.nodes('fromClause');
    const setOperation = (select.string('op') ?? 'SETOP_NONE') !== 'SETOP_NONE';
    const level: Level = { scopes: [...outer.scopes, scopeOf(fromItems, ctes, setOperation)], ctes };
    // The other fields sit beside this level: set-operation arms, VALUES and LIMIT see its CTEs, and so do the
    // subqueries in its FROM that are not LATERAL.
    const beside: Level = { scopes: outer.scopes, ctes };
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
      this.found.push({ ...reference, role });
    }
  }

  /** Records a parameter with what was noted about its location. */
  private parameter(node: AstNode, level: Level): void {
    const location = node.number('location') ?? 0;
    if (this.parameters.has(location)) {
      return;
    }
    const note = this.notes.get(location);
    const column = note?.column;
    this.parameters.set(location, {
      location,
      use: note?.use ?? 'other',
      column: typeof column === 'string' ? { name: column } : column && columnAt(column, level),
      cast: this.casts.get(location),
    });
  }

  /** Notes what `node` says about the parameters directly under it. */
  private noteParameters(node: AstNode): void {
    if (node.is('A_Expr')) {
      this.comparison(node);
    } else if (node.is('TypeCast')) {
      this.cast(node);
    } else if (node.is('UpdateStmt')) {
      for (const target of node.nodes('targetList')) {
        this.note(target.node('val'), 'equality', target.string('name'));
      }
    }
  }

  private cast(node: AstNode): void {
    const argument = node.node('arg');
    const typeName = node.node('typeName');
    const element = typeName?.strings('names').at(-1);
    if (argument?.is('ParamRef') && element !== undefined) {
      const type = typeName && typeName.nodes('arrayBounds').length > 0 ? `${element}[]` : element;
      // The typed-literal form is the only cast the parser gives no location.
      const literal = node.number('location') === -1;
      this.casts.set(argument.number('location') ?? 0, { type: type.toLowerCase(), literal });
    }
  }

  private comparison(node: AstNode): void {
    const kind = node.string('kind') ?? '';
    const left = node.node('lexpr');
    const right = node.node('rexpr');
    const items = right?.is('List') ? right.nodes('items') : [];
    if (kind === 'AEXPR_OP') {
      this.pair(left, right, COMPARISON_USES.get(node.strings('name').at(-1) ?? '') ?? 'other');
    } else if (kind === 'AEXPR_IN') {
      for (const item of items) {
        this.pair(left, item, 'equality');
      }
    } else if (kind.includes('BETWEEN')) {
      this.between(left, items);
    } else if (kind === 'AEXPR_OP_ANY' || kind === 'AEXPR_OP_ALL') {
      const array = arrayIn(right);
      if (array) {
        const use = COMPARISON_USES.get(node.strings('name').at(-1) ?? '') ?? 'other';
        for (const element of array.nodes('elements')) {
          this.pair(left, element, use);
        }
      } else {
        this.note(right, 'array', left);
        this.note(left, 'element', right);
      }
    } else {
      const use = PAIRED_KIND_USES.get(kind);
      if (use) {
        this.pair(left, right, use);
      }
    }
  }

  /** Notes the bounds of a BETWEEN, and the value they bound when that is the parameter. */
  private between(value: AstNode | undefined, bounds: readonly AstNode[]): void {
    const [lower, upper] = bounds;
    this.note(
      value,
      'range',
      bounds.find((bound) => bound.is('ColumnRef'))
    );
    this.note(lower, 'lower', value);
    this.note(upper, 'upper', value);
  }

  /** Notes two compared operands, either of which may be the parameter; rows are compared by position. */
  private pair(left: AstNode | undefined, right: AstNode | undefined, use: ParameterRole): void {
    if (left?.is('RowExpr') && right?.is('RowExpr')) {
      const others = right.nodes('args');
      for (const [index, item] of left.nodes('args').entries()) {
        this.pair(item, others[index], use);
      }
      return;
    }
    this.note(left, use, right);
    this.note(right, use, left);
  }

  /** Notes the parameter `operand` is, if it is one. `other` counts as its column only when it is one. */
  private note(operand: AstNode | undefined, use: ParameterRole, other?: AstNode | string): void {
    const parameter = parameterIn(operand);
    if (parameter) {
      const column = typeof other === 'string' || other?.is('ColumnRef') ? other : undefined;
      this.notes.set(parameter.number('location') ?? 0, { use, column });
    }
  }
}
