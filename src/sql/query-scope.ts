import type { JsonObject } from '../json.ts';
import type { CandidateScope, ColumnReference } from './catalog-columns.ts';
import { writtenTableName } from './catalog-columns.ts';
import type { SqlType } from './expressions.ts';
import { columnIn, typeOf } from './expressions.ts';
import type { AstNode } from './pg-ast.ts';

/** A FROM subquery or CTE: the query behind it and where that is written. */
interface Derived {
  readonly select: AstNode;
  readonly level: Level;
  /** The column aliases, which rename the first outputs of the query by position. */
  readonly columns: readonly string[];
  /**
   * The outputs of the query, undefined when its syntax does not give them. They are read once, on the first call, for
   * all the references to a CTE.
   */
  readonly outputs: () => Outputs | undefined;
}

/** The last position of each output name of a query. The name `undefined` stands for one the syntax does not give. */
interface Outputs {
  readonly last: ReadonlyMap<string | undefined, number>;
}

/** The name Postgres gives an output it finds no name for. */
const UNNAMED = '?column?';

/** A FROM item, as a column can name it. */
interface Source {
  /** The one name a qualifier can use: the alias, else the relname. */
  readonly name: string | undefined;
  /** Set only for an unaliased table written with a schema. */
  readonly schema: string | undefined;
  /** A table's `writtenTableName`, the query behind a derived table or CTE, or undefined for a function. */
  readonly origin: string | Derived | undefined;
  /** Something other than a table of this level could produce an unqualified column. */
  readonly opaque: boolean;
}

/** A source that a qualifier can name. */
interface SourceItem extends Source {
  /** Its number among the items of its query level. */
  readonly item: number;
}

/** The alias of a join, or that of its USING clause, which names only the USING columns and hides nothing. */
interface JoinAlias {
  readonly name: string;
  /** Negative, so that it is the number of no source. */
  readonly item: number;
  /** The column aliases of the join, which rename its first columns by position. */
  readonly renamed: readonly string[];
  /** The sources of the join. */
  readonly sources: readonly Source[];
}

/** What a qualifier can name. */
type Named = SourceItem | JoinAlias;

/** What FROM items put in a scope, both in FROM order. */
interface Namespace {
  /** The alias of a join stands for everything inside it. */
  readonly named: readonly Named[];
  /** What an unqualified column can come from, the sources under a join alias included. */
  readonly sources: readonly Source[];
}

/** The FROM items a column can name or come from where it is written. */
interface Scope extends Namespace {
  readonly candidates: CandidateScope;
  /** The same object in the scope of a query level and in those of its ON conditions. */
  readonly token: object;
}

/**
 * A step of walking a FROM clause: an item that is no join, or a join, which comes after its two sides. Each has the
 * level it is walked at; a join's is that of its ON condition, which sees only the two sides, under their own names.
 */
export interface FromStep {
  readonly node: AstNode;
  readonly level: Level;
}

/** A CTE and the level its body is walked at. */
interface CteBody {
  readonly cte: AstNode;
  readonly level: Level;
}

/** Where a walk is: the scopes of the query levels around it (innermost last) and the CTEs visible there. */
export interface Level {
  readonly ctes: ReadonlyMap<string, Derived | undefined>;
  readonly scopes: readonly Scope[];
}

/** The level outside every statement. */
export const OUTSIDE: Level = { scopes: [], ctes: new Map() };

/** The levels a statement opens. `bodies` are those of its WITH, and `from` the steps of walking its FROM. */
interface StatementLevels {
  readonly level: Level;
  readonly beside: Level;
  readonly bodies: readonly CteBody[];
  readonly from: readonly FromStep[];
}

/** The column a parameter goes with, as written, and the references that can place it, in the order to try them. */
export interface ComparedColumn {
  readonly name: string;
  readonly references: readonly ColumnReference[];
  /** Set when a derived table or CTE computes the column from no source column, with the type when its syntax says it. */
  readonly computed?: Computed;
}

interface Computed {
  readonly type: SqlType | undefined;
}

/** `extended` is set for a CTE with a SEARCH or CYCLE clause, which adds outputs that the query does not list. */
function derivedFrom(
  select: AstNode | undefined,
  level: Level,
  columns: readonly string[],
  extended = false
): Derived | undefined {
  if (!select?.is('SelectStmt')) {
    return undefined;
  }
  let read: { readonly outputs: Outputs | undefined } | undefined;
  const outputs = (): Outputs | undefined => {
    read ??= { outputs: extended ? undefined : outputsOf(select) };
    return read.outputs;
  };
  return { select, level, columns, outputs };
}

/**
 * The CTEs of a WITH clause written at `outer`: each with the level of its body, and the CTEs visible after the clause.
 * A body sees the levels around the WITH; in a non-recursive WITH, only the CTEs defined before it.
 */
function withScope(
  withClause: AstNode | undefined,
  outer: Level
): { readonly ctes: Level['ctes']; readonly bodies: readonly CteBody[] } {
  if (!withClause) {
    return { ctes: outer.ctes, bodies: [] };
  }
  const recursive = withClause.fields.recursive === true;
  const visible = new Map(outer.ctes);
  const bodies: CteBody[] = [];
  const ctes = withClause.nodes('ctes');
  if (recursive) {
    for (const cte of ctes) {
      visible.set(cte.string('ctename') ?? '', undefined);
    }
  }
  for (const cte of ctes) {
    // In a recursive WITH every body shares the live `visible`, which the later turns of this loop fill in.
    const level: Level = { scopes: outer.scopes, ctes: recursive ? visible : new Map(visible) };
    bodies.push({ cte, level });
    const extended = cte.node('search_clause') !== undefined || cte.node('cycle_clause') !== undefined;
    const derived = derivedFrom(cte.node('ctequery'), level, cte.strings('aliascolnames'), extended);
    visible.set(cte.string('ctename') ?? '', derived);
  }
  return { ctes: visible, bodies };
}

/** Whether a RangeVar reads a CTE rather than a table: an unqualified name of a CTE visible where it is written. */
export function isCteReference(rangeVar: AstNode, ctes: Level['ctes']): boolean {
  const relname = rangeVar.string('relname');
  return rangeVar.string('schemaname') === undefined && relname !== undefined && ctes.has(relname);
}

/**
 * The level a FROM item is walked at, inside `beside`, the level the FROM clause is written in. `before` gives the scope
 * of the FROM items before it: a LATERAL subquery and a function see them, a table and a subquery not marked LATERAL
 * do not.
 */
function fromItemLevel(item: AstNode, beside: Level, before: () => Scope): Level {
  return item.is('RangeVar') || (item.is('RangeSubselect') && item.fields.lateral !== true)
    ? beside
    : { scopes: [...beside.scopes, before()], ctes: beside.ctes };
}

/** The source a FROM item that is no join is, walked at `level`, with `ctes` visible where it is written. */
function sourceOf(item: AstNode, level: Level, ctes: Level['ctes']): Source {
  const alias = item.node('alias');
  const aliasname = alias?.string('aliasname');
  const columns = alias?.strings('colnames') ?? [];
  const relname = item.string('relname');
  if (item.is('RangeVar') && relname !== undefined && !isCteReference(item, ctes)) {
    const schema = item.string('schemaname');
    return {
      name: aliasname ?? relname,
      schema: aliasname === undefined ? schema : undefined,
      origin: writtenTableName(schema, relname),
      // Column aliases rename the item's columns, so a name of this level may be one the catalog does not show.
      opaque: columns.length > 0,
    };
  }
  // A CTE reference, a subquery, a function or a table function: its columns come from elsewhere.
  let origin: Derived | undefined;
  if (item.is('RangeVar') && relname !== undefined) {
    const cte = ctes.get(relname);
    origin = cte && { ...cte, columns: [...columns, ...cte.columns.slice(columns.length)] };
  } else if (item.is('RangeSubselect')) {
    origin = derivedFrom(item.node('subquery'), level, columns);
  }
  return {
    name: aliasname ?? relname,
    schema: undefined,
    origin,
    opaque: true,
  };
}

/** The tables of the sources an unqualified column can belong to. */
function tablesOf(sources: readonly Source[]): readonly string[] {
  return [...new Set(sources.flatMap(({ origin }) => (typeof origin === 'string' ? [origin] : [])))];
}

/** Where to search `sources` for a column that names none of them. */
function candidatesOf(sources: readonly Source[]): CandidateScope {
  return { tables: tablesOf(sources), opaque: sources.some((source) => source.opaque) };
}

/** The scope of `namespace`. A `setOperation` scope is opaque: its names are the output columns of its arms. */
function scopeWith({ named, sources }: Namespace, token: object, setOperation = false): Scope {
  const { tables, opaque } = candidatesOf(sources);
  return { named, sources, candidates: { tables, opaque: setOperation || opaque }, token };
}

/** A new namespace with what `first` and then `second` hold. */
function joined(first: Namespace, second: Namespace): Namespace {
  return { named: [...first.named, ...second.named], sources: [...first.sources, ...second.sources] };
}

/** The scope of a FROM clause, the steps of walking it in FROM order, and a number that none of its sources has. */
interface FromScope {
  readonly scope: Scope;
  readonly from: readonly FromStep[];
  readonly nextItem: number;
}

/** Joins and TABLESAMPLE are entered for the scope. `beside` is the level the items are written in. */
function scopeOf(fromItems: readonly AstNode[], beside: Level, setOperation: boolean): FromScope {
  const from: FromStep[] = [];
  const token = {};
  let nextItem = 0;
  let nextAlias = -1;
  const aliasNamed = (name: string, renamed: readonly string[], sources: readonly Source[]): JoinAlias => {
    const item = nextAlias;
    nextAlias -= 1;
    return { name, item, renamed, sources };
  };
  const levelOf = (scope: Scope): Level => ({ scopes: [...beside.scopes, scope], ctes: beside.ctes });
  // `before` gives what the FROM items before `item` hold. It copies them, so only what needs them calls it.
  const add = (item: AstNode | undefined, before: () => Namespace): Namespace => {
    if (item === undefined) {
      return { named: [], sources: [] };
    }
    if (item.is('JoinExpr')) {
      const left = add(item.node('larg'), before);
      const sides = joined(
        left,
        add(item.node('rarg'), () => joined(before(), left))
      );
      const usingName = item.node('join_using_alias')?.string('aliasname');
      const using = usingName === undefined ? [] : [aliasNamed(usingName, [], sides.sources)];
      const inner: Namespace = { named: [...sides.named, ...using], sources: sides.sources };
      from.push({ node: item, level: levelOf(scopeWith(inner, token, setOperation)) });
      const alias = item.node('alias');
      const name = alias?.string('aliasname');
      if (name === undefined) {
        return inner;
      }
      const renamed = alias?.strings('colnames') ?? [];
      // A source that stands for the new names, added after the ON condition, which does not see them.
      const sources: readonly Source[] =
        renamed.length > 0
          ? [...inner.sources, { name: undefined, schema: undefined, origin: undefined, opaque: true }]
          : inner.sources;
      return { named: [aliasNamed(name, renamed, sources)], sources };
    }
    const level = fromItemLevel(item, beside, () => scopeWith(before(), token, setOperation));
    from.push({ node: item, level });
    const relation = item.is('RangeTableSample') ? item.node('relation') : item;
    if (!relation) {
      return { named: [], sources: [] };
    }
    const source: SourceItem = { ...sourceOf(relation, level, beside.ctes), item: nextItem };
    nextItem += 1;
    return { named: [source], sources: [source] };
  };
  const named: Named[] = [];
  const sources: Source[] = [];
  for (const fromItem of fromItems) {
    const added = add(fromItem, () => ({ named: [...named], sources: [...sources] }));
    for (const entry of added.named) {
      named.push(entry);
    }
    for (const source of added.sources) {
      sources.push(source);
    }
  }
  return { scope: scopeWith({ named, sources }, token, setOperation), from, nextItem };
}

/**
 * The level a SelectStmt opens inside `outer`, and the one beside it: set-operation arms, VALUES and LIMIT see its
 * CTEs but not its FROM, and so do the subqueries in its FROM that are not LATERAL.
 */
export function levelsOf(select: AstNode, outer: Level): StatementLevels {
  const { ctes, bodies } = withScope(select.node('withClause'), outer);
  const beside: Level = { scopes: outer.scopes, ctes };
  const setOperation = (select.string('op') ?? 'SETOP_NONE') !== 'SETOP_NONE';
  const { scope, from } = scopeOf(select.nodes('fromClause'), beside, setOperation);
  return { level: { scopes: [...outer.scopes, scope], ctes }, beside, bodies, from };
}

const WRITES: ReadonlySet<string> = new Set(['InsertStmt', 'UpdateStmt', 'DeleteStmt', 'MergeStmt']);

/** Whether a statement is an INSERT, UPDATE, DELETE or MERGE. */
export function isWrite(stmt: AstNode): boolean {
  return WRITES.has(stmt.type);
}

/** The levels of a write. */
interface WriteLevels extends StatementLevels {
  /** The level of a WHEN clause of a MERGE, which reads only the sides that have a row there. */
  readonly whenLevel: (when: AstNode) => Level;
  /** Reads the target and `excluded`, a row of the target: that of ON CONFLICT. */
  readonly conflict: Level;
}

/**
 * The levels of a write (`isWrite`) inside `outer`. `level` reads the FROM items and then the target table. The FROM
 * items themselves do not see the target.
 */
export function levelsOfWrite(stmt: AstNode, outer: Level): WriteLevels {
  const { ctes, bodies } = withScope(stmt.node('withClause'), outer);
  const beside: Level = { scopes: outer.scopes, ctes };
  const merged = stmt.node('sourceRelation');
  const items = merged ? [merged] : [...stmt.nodes('fromClause'), ...stmt.nodes('usingClause')];
  const { scope, from, nextItem } = scopeOf(items, beside, false);
  const relation = stmt.node('relation');
  // The target is a table even when a CTE has its name.
  const target = relation && sourceOf(relation, beside, OUTSIDE.ctes);
  const targetsFrom = (first: number): readonly SourceItem[] => (target ? [{ ...target, item: first }] : []);
  const levelReading = (namespace: Namespace, token: object): Level => ({
    scopes: [...outer.scopes, scopeWith(namespace, token)],
    ctes,
  });
  const reading = (sources: readonly SourceItem[]): Namespace => ({ named: sources, sources });
  // The token of the levels that read the target without the FROM items, where its number starts at 0.
  const alone = {};
  const targets = targetsFrom(0);
  const excluded = targets.map((source) => ({ ...source, name: 'excluded', schema: undefined, item: 1 }));
  const level = levelReading(joined(scope, reading(targetsFrom(nextItem))), items.length > 0 ? scope.token : alone);
  const whenLevels = new Map([
    ['MERGE_WHEN_NOT_MATCHED_BY_SOURCE', levelReading(reading(targets), alone)],
    ['MERGE_WHEN_NOT_MATCHED_BY_TARGET', levelReading(scope, scope.token)],
  ]);
  return {
    level,
    whenLevel: (when) => whenLevels.get(when.string('matchKind') ?? '') ?? level,
    conflict: levelReading(reading([...targets, ...excluded]), alone),
    beside,
    bodies,
    from,
  };
}

/** The innermost of `scopes` (innermost last) in which `itemIn` finds an item: that item, and the index of the scope. */
function innermost(
  scopes: readonly Scope[],
  itemIn: (scope: Scope) => number | undefined
): { readonly item: number; readonly depth: number } | undefined {
  for (const [depth, scope] of [...scopes.entries()].toReversed()) {
    const item = itemIn(scope);
    if (item !== undefined) {
      return { item, depth };
    }
  }
  return undefined;
}

/** The number of the first source of `scope` that `matches` and that a qualifier can reach. */
function sourceNamed({ named }: Scope, matches: (source: Source) => boolean): number | undefined {
  return named.find((entry) => !('renamed' in entry) && matches(entry))?.item;
}

/**
 * The number of the source a column qualifier names in `scope` (`t` for `t.col`, `s` and `t` for `s.t.col`). `t` is an
 * alias, else an unaliased table or CTE of the level by its name, whether or not a table's FROM item names a schema
 * (Postgres accepts `orders.col` for `FROM public.orders`, and hides an aliased item's own name behind its alias).
 * `s.t` is an unaliased table written with exactly that schema and relname.
 */
function positionNamed(scope: Scope, qualifier: readonly string[]): number | undefined {
  if (qualifier.length === 0 || qualifier.length > 2) {
    return undefined;
  }
  const name = qualifier.at(-1);
  const schema = qualifier.length === 2 ? qualifier[0] : undefined;
  return sourceNamed(scope, (source) => source.name === name && (schema === undefined || source.schema === schema));
}

/** The queries behind the derived tables and CTEs among `sources`. */
function derivedOf(sources: readonly Source[]): Derived[] {
  return sources.flatMap(({ origin }) => (typeof origin === 'object' ? [origin] : []));
}

/**
 * Where a column can come from: a reference to a table, and the derived tables that may produce it. There is neither
 * outside every SelectStmt, nor for a qualifier no scope knows.
 */
function lookup(
  qualifier: readonly string[],
  column: string,
  level: Level
): { readonly reference: ColumnReference | undefined; readonly sources: readonly Derived[] } {
  if (level.scopes.length === 0) {
    return { reference: undefined, sources: [] };
  }
  if (qualifier.length === 0) {
    const scopes = level.scopes.toReversed();
    return {
      reference: { column, scopes: scopes.map(({ candidates }) => candidates) },
      sources: scopes.flatMap(({ sources }) => derivedOf(sources)),
    };
  }
  // Qualified column (u.name, or s.t.name), possibly of an enclosing query (a correlated reference).
  const found = itemNamed(level.scopes, qualifier);
  const entry = found && level.scopes[found.depth]?.named.find(({ item }) => item === found.item);
  if (entry && 'renamed' in entry) {
    // The syntax does not say which column a column alias of the join renames.
    if (entry.renamed.includes(column)) {
      return { reference: undefined, sources: [] };
    }
    const { sources } = entry;
    return { reference: { column, scopes: [candidatesOf(sources)] }, sources: derivedOf(sources) };
  }
  const origin = entry?.origin;
  if (typeof origin === 'string') {
    return { reference: { column, table: origin }, sources: [] };
  }
  return { reference: undefined, sources: origin ? [origin] : [] };
}

/** The names in a ColumnRef, a star as `*`. */
function fieldNames(node: AstNode): string[] {
  return node.nodes('fields').map((field) => (field.is('String') ? (field.string('sval') ?? '') : '*'));
}

/** What following one compared column has found. */
interface Trail {
  /**
   * The output columns already followed in each query. A recursive CTE reads itself, and a chain of CTEs that each read
   * the previous one twice would otherwise be followed an exponential number of times.
   */
  readonly seen: Map<JsonObject, Set<string>>;
  /** The derived tables being followed, one inside another. */
  depth: number;
  computed?: Computed;
}

/** A chain of CTEs that each read the one before is followed by recursion, which would overflow the stack. */
const MAX_DEPTH = 200;

/** Every reference that can place a column: the one to a table first, then those the derived tables lead to. */
function referencesTo(qualifier: readonly string[], name: string, level: Level, trail: Trail): ColumnReference[] {
  const { reference, sources } = lookup(qualifier, name, level);
  return [...(reference ? [reference] : []), ...sources.flatMap((source) => followed(source, name, trail))];
}

/** Whether a select-list expression is a star: `*`, `t.*` or `(expr).*`. */
function isStar(value: AstNode | undefined): boolean {
  if (value?.is('ColumnRef')) {
    return value.nodes('fields').some((part) => part.is('A_Star'));
  }
  return value?.is('A_Indirection') === true && value.nodes('indirection').some((part) => part.is('A_Star'));
}

/**
 * The select-list entries whose position is known: those before the first star, which stands for as many columns as its
 * tables have, and only the catalog knows how many.
 */
function placedTargets(targets: readonly AstNode[]): readonly AstNode[] {
  const star = targets.findIndex((target) => isStar(target.node('val')));
  return star === -1 ? targets : targets.slice(0, star);
}

/** The name a ColumnRef gives when it is a single name, as a target-list alias in ORDER BY would be. */
function singleName(node: AstNode): string | undefined {
  const fields = node.is('ColumnRef') ? node.nodes('fields') : [];
  return fields.length === 1 ? fields[0]?.string('sval') : undefined;
}

/** The position an integer constant gives, as an ORDER BY item would; undefined for anything else. */
function position(node: AstNode): number | undefined {
  const value = node.is('A_Const') ? node.node('ival')?.number('ival') : undefined;
  return value !== undefined && value > 0 ? value : undefined;
}

/**
 * The expressions the items of an ORDER BY or DISTINCT ON name, each once: a single name is read as the output column of
 * that name first, and an integer as the output column at that position. Any other item is its own expression. Many
 * items can name one expression, and reading it for each would take the product of their number and its size.
 */
export function namedExpressions(targets: readonly AstNode[], items: readonly AstNode[]): AstNode[] {
  const placed = placedTargets(targets);
  const byName = new Map(targets.map((target) => [target.string('name'), target]));
  const expressions = items.map((item) => {
    const name = singleName(item);
    const index = position(item);
    const named = name === undefined ? undefined : byName.get(name);
    const target = named ?? (index === undefined ? undefined : placed[index - 1]);
    return target?.node('val') ?? item;
  });
  // Reading a node again gives a new AstNode over the same `fields`.
  return [...new Map(expressions.map((node) => [node.fields, node])).values()];
}

/** The name of a select-list entry, when its syntax gives one. */
function outputName(target: AstNode): string | undefined {
  const value = target.node('val');
  return target.string('name') ?? (value?.is('ColumnRef') ? fieldNames(value).at(-1) : undefined);
}

/**
 * The name Postgres gives an output that has none, for the expressions it takes one from by a simple rule: a column, a
 * function, a cast (the name of what it casts, else the type), a constant and an operator.
 */
function givenName(value: AstNode | undefined): string | undefined {
  if (value?.is('ColumnRef')) {
    return fieldNames(value).at(-1);
  }
  if (value?.is('FuncCall')) {
    return value.strings('funcname').at(-1);
  }
  if (value?.is('TypeCast')) {
    let inner = value.node('arg');
    while (inner?.is('TypeCast')) {
      inner = inner.node('arg');
    }
    const name = givenName(inner);
    return name === UNNAMED ? value.node('typeName')?.strings('names').at(-1) : name;
  }
  const operator = value?.is('A_Expr') && value.string('kind') === 'AEXPR_OP';
  return operator || value?.is('A_Const') ? UNNAMED : undefined;
}

/**
 * The outputs of a query, those of its leftmost arm. Undefined with a star, whose outputs the syntax does not give.
 */
function outputsOf(select: AstNode): Outputs | undefined {
  let arm = select;
  for (let left = arm.node('larg'); left; left = left.node('larg')) {
    arm = left;
  }
  const targets = arm.nodes('targetList');
  if (targets.some((target) => isStar(target.node('val')))) {
    return undefined;
  }
  const [row] = arm.nodes('valuesLists');
  const names = row?.is('List')
    ? row.nodes('items').map((_item, index) => `column${index + 1}`)
    : targets.map((target) => target.string('name') ?? givenName(target.node('val')));
  return { last: new Map(names.map((name, index) => [name, index])) };
}

/** Whether something other than a table can produce a column `name` from this FROM item. */
function mayProduce({ opaque, origin }: Source, name: string): boolean {
  if (!opaque) {
    return false;
  }
  if (typeof origin !== 'object') {
    return true;
  }
  const { columns } = origin;
  const outputs = origin.outputs();
  // The column aliases replace the names of the first outputs.
  const keeps = (output: string | undefined): boolean => (outputs?.last.get(output) ?? -1) >= columns.length;
  return !outputs || columns.includes(name) || keeps(name) || keeps(undefined);
}

/**
 * The references behind the output column `name` of a derived table. A star stands for the FROM of its query, and a set
 * operation takes its column names from its leftmost arm. An expression leads to the column `columnIn` finds in it.
 */
function followed({ select, level, columns }: Derived, name: string, trail: Trail): ColumnReference[] {
  if (trail.depth >= MAX_DEPTH) {
    return [];
  }
  // Column aliases differ between the references to one CTE, so they are part of what was followed.
  const key = JSON.stringify([name, columns]);
  const done = trail.seen.get(select.fields) ?? new Set();
  if (done.has(key)) {
    return [];
  }
  done.add(key);
  trail.seen.set(select.fields, done);
  let arm = select;
  let outer = level;
  for (let left = arm.node('larg'); left; left = left.node('larg')) {
    outer = levelsOf(arm, outer).beside;
    arm = left;
  }
  const inner = levelsOf(arm, outer).level;
  const behind = (value: AstNode | undefined): ColumnReference[] => {
    // A composite star, `(expr).*`, is no column.
    const column = columnIn(value);
    if (!column) {
      if (value && !isStar(value)) {
        trail.computed ??= { type: typeOf(value) };
      }
      return [];
    }
    const names = fieldNames(column);
    const last = names.at(-1);
    trail.depth += 1;
    const references = referencesTo(names.slice(0, -1), last === undefined || last === '*' ? name : last, inner, trail);
    trail.depth -= 1;
    return references;
  };
  const targets = arm.nodes('targetList');
  const renamed = columns.indexOf(name);
  if (renamed !== -1) {
    return behind(placedTargets(targets)[renamed]?.node('val'));
  }
  const named = targets.slice(columns.length).find((target) => outputName(target) === name);
  if (named) {
    return behind(named.node('val'));
  }
  return targets.flatMap((target) => {
    const value = target.node('val');
    return isStar(value) ? behind(value) : [];
  });
}

/** The qualifier and the column name of a ColumnRef, or undefined for a star. */
function columnName(node: AstNode): { readonly qualifier: readonly string[]; readonly name: string } | undefined {
  const fields = fieldNames(node);
  const name = fields.at(-1);
  return name === undefined || fields.includes('*') ? undefined : { qualifier: fields.slice(0, -1), name };
}

/** Where a column reference reads its column. */
export interface Place {
  readonly name: string;
  /** The number of query levels around the one it reads. */
  readonly depth: number;
  /** The token of the level it reads. It is the same object wherever the walk is in that level. */
  readonly level: object;
  /**
   * The item of that FROM it is a column of: the one its qualifier names, or the only one. It is the number of a source,
   * or the `item` of a join alias.
   */
  readonly item: number | undefined;
  /**
   * The tables of that level, for the catalog to say whether one has the column; opaque when something else there may
   * produce one of this name.
   */
  readonly tables: CandidateScope;
}

/** The place of the column `name` in the FROM of `scope`. */
function placeIn(scope: Scope, depth: number, name: string, item: number | undefined): Place {
  const opaque = scope.sources.some((source) => mayProduce(source, name));
  const tables = { tables: scope.candidates.tables, opaque };
  return { name, depth, level: scope.token, item, tables };
}

/**
 * The FROM item or join alias a column qualifier names. The innermost scope that has it decides, so a correlated
 * reference reaches the enclosing query's table. When no FROM item is written `s.t`, that qualifier names an item `t`
 * that writes no schema, which Postgres refuses unless `t` resolves into `s`. Undefined for a qualifier no scope knows.
 */
function itemNamed(
  scopes: readonly Scope[],
  qualifier: readonly string[]
): { readonly item: number; readonly depth: number } | undefined {
  const [first, name] = qualifier;
  const named = innermost(scopes, (scope) => {
    const join =
      qualifier.length === 1 ? scope.named.findLast((entry) => 'renamed' in entry && entry.name === first) : undefined;
    return join?.item ?? positionNamed(scope, qualifier);
  });
  if (named || qualifier.length !== 2 || name === undefined) {
    return named;
  }
  const table = writtenTableName(undefined, name);
  return innermost(scopes, (scope) => sourceNamed(scope, (source) => source.name === name && source.origin === table));
}

/**
 * The places a ColumnRef can read, by its syntax: the one its qualifier names, or for a column without a qualifier one
 * in each level with a FROM, innermost first. None for a star, and for a column no level can have.
 */
export function placesAt(node: AstNode, { scopes }: Level): readonly Place[] {
  const column = columnName(node);
  if (!column) {
    return [];
  }
  const { name, qualifier } = column;
  if (qualifier.length > 0) {
    const named = itemNamed(scopes, qualifier);
    const scope = named && scopes[named.depth];
    return scope ? [placeIn(scope, named.depth, name, named.item)] : [];
  }
  const places: Place[] = [];
  for (const [depth, scope] of [...scopes.entries()].toReversed()) {
    // A column without a qualifier is of the only thing the FROM names: one source, or a join alias that covers it all.
    const { named, sources } = scope;
    if (sources.length > 0) {
      places.push(placeIn(scope, depth, name, named.length === 1 ? named[0]?.item : undefined));
    }
  }
  return places;
}

/** The reference of a ColumnRef to a table; none for a star or a column of a derived table. */
export function referenceAt(node: AstNode, level: Level): ColumnReference | undefined {
  const column = columnName(node);
  return column && lookup(column.qualifier, column.name, level).reference;
}

/** The column a ColumnRef names at `level`, or undefined for a star. */
export function comparedColumnAt(node: AstNode, level: Level): ComparedColumn | undefined {
  const column = columnName(node);
  if (!column) {
    return undefined;
  }
  const trail: Trail = { seen: new Map(), depth: 0 };
  const references = referencesTo(column.qualifier, column.name, level, trail);
  const unique = new Map(references.map((reference) => [JSON.stringify(reference), reference]));
  return { name: column.name, references: [...unique.values()], ...(trail.computed && { computed: trail.computed }) };
}
