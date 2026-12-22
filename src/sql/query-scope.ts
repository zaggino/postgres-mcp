import type { JsonObject } from '../json.ts';
import type { CandidateScope, ColumnReference } from './catalog-columns.ts';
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

/** A FROM subquery or CTE: the query behind it and where that is written. */
interface Derived {
  readonly select: AstNode;
  readonly level: Level;
  /** The column aliases, which rename the first outputs of the query by position. */
  readonly columns: readonly string[];
}

/** The tables a query level reads. */
interface Scope {
  readonly entries: readonly TableEntry[];
  /** The tables an unqualified column of this level can belong to, and whether something else could produce it. */
  readonly candidate: CandidateScope;
  /**
   * Derived-table aliases and CTE names (and aliases of CTEs and other FROM items that are no table) in this scope, to
   * the query behind each; undefined when there is none to follow, as for a function.
   */
  readonly derived: ReadonlyMap<string, Derived | undefined>;
  /** The derived tables of the FROM clause that have a query, in FROM order. */
  readonly sources: readonly Derived[];
}

/** Where a walk is: the scopes of the query levels around it (innermost last) and the CTEs visible there. */
export interface Level {
  readonly ctes: ReadonlyMap<string, Derived | undefined>;
  readonly scopes: readonly Scope[];
}

/** The column a parameter goes with, as written, and the references that can place it, in the order to try them. */
export interface ComparedColumn {
  readonly name: string;
  readonly references: readonly ColumnReference[];
}

function derivedFrom(select: AstNode | undefined, level: Level, columns: readonly string[]): Derived | undefined {
  return select?.is('SelectStmt') ? { select, level, columns } : undefined;
}

/**
 * The CTEs of a WITH clause written at `outer`: each with the level of its body, and the CTEs visible after the clause.
 * A body sees the levels around the WITH; in a non-recursive WITH, only the CTEs defined before it.
 */
export function withScope(
  withClause: AstNode | undefined,
  outer: Level
): { readonly ctes: Level['ctes']; readonly bodies: readonly { readonly cte: AstNode; readonly level: Level }[] } {
  const recursive = withClause?.fields.recursive === true;
  const visible = new Map(outer.ctes);
  const bodies: { cte: AstNode; level: Level }[] = [];
  const ctes = withClause?.nodes('ctes') ?? [];
  if (recursive) {
    for (const cte of ctes) {
      visible.set(cte.string('ctename') ?? '', undefined);
    }
  }
  for (const cte of ctes) {
    const level: Level = { scopes: outer.scopes, ctes: recursive ? visible : new Map(visible) };
    bodies.push({ cte, level });
    visible.set(cte.string('ctename') ?? '', derivedFrom(cte.node('ctequery'), level, cte.strings('aliascolnames')));
  }
  return { ctes: visible, bodies };
}

/** Whether a RangeVar reads a CTE rather than a table: an unqualified name of a CTE visible where it is written. */
export function isCteReference(rangeVar: AstNode, ctes: Level['ctes']): boolean {
  const relname = rangeVar.string('relname');
  return rangeVar.string('schemaname') === undefined && relname !== undefined && ctes.has(relname);
}

/**
 * The tables and table aliases a SelectStmt's FROM items name, in FROM order. Joins and TABLESAMPLE are entered;
 * subqueries, CTEs and functions are not: they name no table of this level. `beside` is the level the items are written
 * in. A `setOperation` scope is opaque from the start: its names are the output columns of its arms.
 */
export function scopeOf(fromItems: readonly AstNode[], beside: Level, setOperation = false): Scope {
  let opaque = setOperation;
  const derived = new Map<string, Derived | undefined>();
  const sources: Derived[] = [];
  const entries: TableEntry[] = [];
  const scopeSoFar = (): Scope => ({
    entries: [...entries],
    candidate: { tables: [...new Set(entries.map((entry) => entry.written))], opaque },
    derived: new Map(derived),
    sources: [...sources],
  });
  const add = (item: AstNode | undefined): void => {
    if (item === undefined) {
      return;
    }
    const alias = item.node('alias');
    const aliasname = alias?.string('aliasname');
    const columns = alias?.strings('colnames') ?? [];
    const relname = item.string('relname');
    if (columns.length > 0) {
      // Column aliases rename the item's columns, so a name of this level may be one the catalog does not show.
      opaque = true;
    }
    if (item.is('JoinExpr')) {
      add(item.node('larg'));
      add(item.node('rarg'));
    } else if (item.is('RangeTableSample')) {
      add(item.node('relation'));
    } else if (item.is('RangeVar') && relname !== undefined && !isCteReference(item, beside.ctes)) {
      const schema = item.string('schemaname');
      const written = writtenTableName(schema, relname);
      entries.push({ schema, relname, written, alias: aliasname });
    } else {
      // A CTE reference, a subquery, a function or a table function: its columns come from elsewhere.
      opaque = true;
      let source: Derived | undefined;
      if (item.is('RangeVar') && relname !== undefined) {
        const cte = beside.ctes.get(relname);
        source = cte && { ...cte, columns: [...columns, ...cte.columns.slice(columns.length)] };
        derived.set(relname, source);
      } else if (item.is('RangeSubselect')) {
        const level: Level =
          item.fields.lateral === true ? { scopes: [...beside.scopes, scopeSoFar()], ctes: beside.ctes } : beside;
        source = derivedFrom(item.node('subquery'), level, columns);
      }
      if (aliasname !== undefined) {
        derived.set(aliasname, source);
      }
      if (source) {
        sources.push(source);
      }
    }
  };
  for (const item of fromItems) {
    add(item);
  }
  return scopeSoFar();
}

/**
 * The level a SelectStmt opens inside `outer`, and the one beside it: set-operation arms, VALUES and LIMIT see its
 * CTEs but not its FROM, and so do the subqueries in its FROM that are not LATERAL.
 */
export function levelsOf(select: AstNode, outer: Level): { readonly level: Level; readonly beside: Level } {
  const withClause = select.node('withClause');
  const ctes = withClause ? withScope(withClause, outer).ctes : outer.ctes;
  const beside: Level = { scopes: outer.scopes, ctes };
  const setOperation = (select.string('op') ?? 'SETOP_NONE') !== 'SETOP_NONE';
  const scope = scopeOf(select.nodes('fromClause'), beside, setOperation);
  return { level: { scopes: [...outer.scopes, scope], ctes }, beside };
}

/**
 * What a column qualifier names (`t` for `t.col`, `s` and `t` for `s.t.col`): the written name of a table, or the query
 * behind a derived table or CTE. The innermost scope of `scopes` (innermost last) that has it decides, so a correlated
 * reference reaches the enclosing query's table. `t` is a table alias, else an unaliased table of the level whose
 * relname is `t`, whether or not its FROM item names a schema (Postgres accepts `orders.col` for `FROM public.orders`,
 * and hides an aliased table's name behind its alias). `s.t` is an unaliased table written with exactly that schema and
 * relname; an unqualified FROM item `t` is not matched, although Postgres accepts `s.t.col` for it when `t` resolves
 * into `s`, because that needs the catalog. Undefined for a qualifier no scope knows.
 */
function sourceForQualifier(scopes: readonly Scope[], relname: string, schema?: string): string | Derived | undefined {
  for (const scope of scopes.toReversed()) {
    if (schema === undefined) {
      const table =
        scope.entries.find((entry) => entry.alias === relname) ??
        scope.entries.find((entry) => entry.alias === undefined && entry.relname === relname);
      if (table) {
        return table.written;
      }
      if (scope.derived.has(relname)) {
        return scope.derived.get(relname);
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
      reference: { column, scopes: scopes.map((scope) => scope.candidate) },
      sources: scopes.flatMap((scope) => scope.sources),
    };
  }
  // Qualified column (u.name, or s.t.name), possibly of an enclosing query (a correlated reference).
  const relname = qualifier.length <= 2 ? qualifier.at(-1) : undefined;
  const schema = qualifier.length === 2 ? qualifier[0] : undefined;
  const source = relname === undefined ? undefined : sourceForQualifier(level.scopes, relname, schema);
  if (typeof source === 'string') {
    return { reference: { column, table: source }, sources: [] };
  }
  return { reference: undefined, sources: source ? [source] : [] };
}

/** The names in a ColumnRef, a star as `*`. */
function fieldNames(node: AstNode): string[] {
  return node.nodes('fields').map((field) => (field.is('String') ? (field.string('sval') ?? '') : '*'));
}

/** Every reference that can place a column: the one to a table first, then those the derived tables lead to. */
function referencesTo(
  qualifier: readonly string[],
  name: string,
  level: Level,
  path: readonly JsonObject[]
): ColumnReference[] {
  const { reference, sources } = lookup(qualifier, name, level);
  return [...(reference ? [reference] : []), ...sources.flatMap((source) => followed(source, name, path))];
}

/** Whether a select-list expression is a star: `*`, `t.*` or `(expr).*`. */
function isStar(value: AstNode | undefined): boolean {
  if (value?.is('ColumnRef')) {
    return value.nodes('fields').some((part) => part.is('A_Star'));
  }
  return value?.is('A_Indirection') === true && value.nodes('indirection').some((part) => part.is('A_Star'));
}

/**
 * The expression of the select-list entry at a 1-based `index`. Undefined when there is none, or when a star comes
 * at or before it: a star stands for as many columns as its tables have, which only the catalog knows.
 */
export function targetAt(targets: readonly AstNode[], index: number | undefined): AstNode | undefined {
  if (index === undefined) {
    return undefined;
  }
  const upTo = targets.slice(0, index).map((target) => target.node('val'));
  return upTo.length === index && !upTo.some(isStar) ? upTo.at(-1) : undefined;
}

/**
 * The references behind the output column `name` of a derived table. A star stands for the FROM of its query, and a set
 * operation takes its column names from its leftmost arm. An expression leads to no table. `path` holds the queries
 * being followed, since a recursive CTE reads itself.
 */
function followed({ select, level, columns }: Derived, name: string, path: readonly JsonObject[]): ColumnReference[] {
  if (path.includes(select.fields)) {
    return [];
  }
  let arm = select;
  let outer = level;
  for (let left = arm.node('larg'); left; left = arm.node('larg')) {
    outer = levelsOf(arm, outer).beside;
    arm = left;
  }
  const inner = levelsOf(arm, outer).level;
  const deeper = [...path, select.fields];
  const behind = (value: AstNode | undefined): ColumnReference[] => {
    if (!value?.is('ColumnRef')) {
      return [];
    }
    const names = fieldNames(value);
    return referencesTo(names.slice(0, -1), names.at(-1) === '*' ? name : (names.at(-1) ?? name), inner, deeper);
  };
  const targets = arm.nodes('targetList');
  const renamed = columns.indexOf(name);
  if (renamed !== -1) {
    return behind(targetAt(targets, renamed + 1));
  }
  const named = targets.slice(columns.length).find((target) => {
    const value = target.node('val');
    const output = target.string('name') ?? (value?.is('ColumnRef') ? fieldNames(value).at(-1) : undefined);
    return output === name;
  });
  if (named) {
    return behind(named.node('val'));
  }
  return targets.flatMap((target) => {
    const value = target.node('val');
    return isStar(value) ? behind(value) : [];
  });
}

/** The reference of a ColumnRef to a table; none for a star or a column of a derived table. */
export function referenceAt(node: AstNode, level: Level): ColumnReference | undefined {
  const fields = fieldNames(node);
  const name = fields.at(-1);
  return name === undefined || fields.includes('*') ? undefined : lookup(fields.slice(0, -1), name, level).reference;
}

/** The column a ColumnRef names at `level`, or undefined for a star. */
export function comparedColumnAt(node: AstNode, level: Level): ComparedColumn | undefined {
  const fields = fieldNames(node);
  const name = fields.at(-1);
  if (name === undefined || fields.includes('*')) {
    return undefined;
  }
  return { name, references: referencesTo(fields.slice(0, -1), name, level, []) };
}
