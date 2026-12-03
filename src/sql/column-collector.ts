import type { CandidateScope, CatalogColumns, UnresolvedColumn } from './catalog-columns.ts';
import { addColumn, writtenTableName } from './catalog-columns.ts';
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

/** A table in a FROM clause: how it was written, and whether an alias hides its name. */
interface TableEntry {
  readonly schema: string | undefined;
  readonly relname: string;
  /** `writtenTableName` of the schema and relname: the table's key until the catalog gives its canonical name. */
  readonly written: string;
  readonly aliased: boolean;
}

/** The tables a query level reads, and its table aliases resolved to written table names. */
interface Scope {
  readonly aliases: ReadonlyMap<string, string>;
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
  const aliases = new Map<string, string>();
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
      entries.push({ schema, relname, written, aliased: aliasname !== undefined });
      if (aliasname !== undefined) {
        aliases.set(aliasname, written);
      }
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
    aliases,
    entries,
    candidate: { tables: [...new Set(entries.map((entry) => entry.written))], opaque },
    derived,
  };
}

/**
 * The written name of the table a column qualifier names (`[t]` for `t.col`, `[s, t]` for `s.t.col`): the innermost
 * scope of `scopes` (innermost last) that has it decides, so a correlated reference reaches the enclosing query's table.
 * `t` is a table alias, else a table of the level whose relname is `t`, whether or not its FROM item names a schema
 * (Postgres accepts `orders.col` for `FROM public.orders`). `s.t` is an unaliased table written with exactly that schema
 * and relname; an unqualified FROM item `t` is not matched, although Postgres accepts `s.t.col` for it when `t` resolves
 * into `s`, because that needs the catalog. Undefined for a derived-table or CTE name, whose columns are collected in
 * its own subquery's scope, and for a qualifier no scope knows.
 */
function tableForQualifier(scopes: readonly Scope[], qualifier: readonly string[]): string | undefined {
  const [first, second] = qualifier;
  for (const scope of scopes.toReversed()) {
    if (second === undefined) {
      const aliased = first === undefined ? undefined : scope.aliases.get(first);
      if (aliased !== undefined) {
        return aliased;
      }
      const table = scope.entries.find((entry) => entry.relname === first);
      if (table) {
        return table.written;
      }
      if (first !== undefined && scope.derived.has(first)) {
        return undefined;
      }
    } else {
      const table = scope.entries.find((entry) => !entry.aliased && entry.schema === first && entry.relname === second);
      if (table) {
        return table.written;
      }
    }
  }
  return undefined;
}

/** The columns a statement uses, by table, with unqualified ones placed by the catalog. */
export interface ColumnUsage {
  /** Every column the statement reads. */
  readonly used: Map<string, Set<string>>;
  /** The columns its WHERE, JOIN, HAVING and ORDER BY conditions read. */
  readonly conditions: Map<string, Set<string>>;
  /** The columns its WHERE, JOIN and HAVING conditions read: the conditions without ORDER BY. */
  readonly filters: Map<string, Set<string>>;
  /** The filter columns compared directly with `=`, `IN` or `= ANY` (`comparesForEquality`): an index can lead with them. */
  readonly equalities: Map<string, Set<string>>;
}

/** The columns of one statement, collected in one walk and resolved through `catalog`. */
export async function collectColumns(stmt: AstNode, catalog: CatalogColumns): Promise<ColumnUsage> {
  const walk = new ColumnWalk();
  walk.statement(stmt);
  return {
    used: await catalog.resolve(walk.used),
    conditions: await catalog.resolve(walk.conditions),
    filters: await catalog.resolve(walk.filters),
    equalities: await catalog.resolve(walk.equalities),
  };
}

/** Columns a walk found, before the catalog places the unqualified ones: the mutable form of `FoundColumns`. */
interface Found {
  readonly columns: Map<string, Set<string>>;
  readonly unresolved: UnresolvedColumn[];
}

/** Where a walk is: the scopes of the query levels around it (innermost last) and the CTE names visible there. */
interface Level {
  readonly ctes: ReadonlySet<string>;
  readonly scopes: readonly Scope[];
}

/** A node to walk: its level and where the column references in it are recorded. */
interface Step {
  readonly level: Level;
  readonly node: AstNode;
  readonly sinks: readonly Found[];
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
function stepsAt(level: Level, nodes: readonly (AstNode | undefined)[], sinks: readonly Found[]): Step[] {
  return nodes.flatMap((node) => (node ? [{ node, level, sinks }] : []));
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
 * One recursive walk over a statement. Each SelectStmt is walked once, with the scopes of the levels around it; its
 * WHERE, JOIN, HAVING and ORDER BY count as conditions (all but ORDER BY also as filters), and its select list, other
 * FROM content, GROUP BY, DISTINCT and WINDOW as used only. A column a filter compares for equality
 * (`comparesForEquality`) is also an equality. A target-list alias or position is resolved only in its own level's
 * ORDER BY and DISTINCT ON, as Postgres does; everywhere else a single name is an input column.
 */
class ColumnWalk {
  readonly used: Found = { columns: new Map(), unresolved: [] };
  readonly conditions: Found = { columns: new Map(), unresolved: [] };
  readonly filters: Found = { columns: new Map(), unresolved: [] };
  readonly equalities: Found = { columns: new Map(), unresolved: [] };

  /** Walks a statement; one that is no SelectStmt contributes the SelectStmts inside it. */
  statement(stmt: AstNode): void {
    this.walk({ node: stmt, level: OUTSIDE, sinks: [] });
  }

  /** Walks each step in order. */
  private walkAll(steps: readonly Step[]): void {
    for (const step of steps) {
      this.walk(step);
    }
  }

  /** Walks a node, walking each SelectStmt reached as a query level inside the step's level. */
  private walk(step: Step): void {
    const { node, sinks } = step;
    if (node.is('SelectStmt')) {
      this.select(node, step.level);
    } else if (node.is('ColumnRef')) {
      this.columnRef(node, step.level, sinks);
    } else if (sinks.includes(this.filters) && comparesForEquality(node)) {
      // Only a column that is itself an operand is compared for equality, not one inside an operand's expression.
      for (const child of node.children()) {
        this.walk({ ...step, node: child, sinks: child.is('ColumnRef') ? [...sinks, this.equalities] : sinks });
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
    const fromItems = select.nodes('fromClause');
    const setOperation = (select.string('op') ?? 'SETOP_NONE') !== 'SETOP_NONE';
    const level: Level = { scopes: [...outer.scopes, scopeOf(fromItems, ctes, setOperation)], ctes };
    // The other fields sit beside this level: set-operation arms, VALUES and LIMIT see its CTEs, and so do the
    // subqueries in its FROM that are not LATERAL.
    const beside: Level = { scopes: outer.scopes, ctes };
    const plain = [this.used];
    const condition = [...plain, this.conditions];
    const filter = [...condition, this.filters];
    const walk = (nodes: readonly (AstNode | undefined)[], sinks: readonly Found[]): void => {
      this.walkAll(stepsAt(level, nodes, sinks));
    };

    const targets = select.nodes('targetList');
    const aliases = new Map<string, AstNode>();
    for (const target of targets) {
      const name = target.string('name');
      const expression = target.node('val');
      if (name && expression) {
        aliases.set(name, expression);
      }
      walk([expression], plain);
    }
    // ORDER BY and DISTINCT ON read a single name as the output column of that name first, and an integer as the
    // output column at that position: its expression counts.
    const outputFirst = (node: AstNode | undefined): AstNode | undefined => {
      const name = singleName(node);
      const named = name === undefined ? undefined : aliases.get(name);
      return named ?? targetAt(targets, position(node)) ?? node;
    };
    walk([select.node('whereClause')], filter);
    for (const [index, item] of fromItems.entries()) {
      this.fromItem(item, level, beside, fromItems.slice(0, index));
    }
    walk(select.nodes('groupClause'), plain);
    walk(select.nodes('distinctClause').map(outputFirst), plain);
    walk(select.nodes('windowClause'), plain);
    walk([select.node('havingClause')], filter);
    walk(
      select.nodes('sortClause').map((sortItem) => outputFirst(sortItem.node('node'))),
      condition
    );

    // The WITH clause sees the CTEs around it (the walk adds its own per CTE body).
    for (const field of Object.keys(select.fields)) {
      if (NESTED_ONLY_FIELDS.has(field)) {
        // `operand` gives one node, a list of nodes or nothing; the steps want a list.
        const nodes = [select.operand(field) ?? []].flat();
        this.walkAll(stepsAt(field === 'withClause' ? outer : beside, nodes, []));
      }
    }
  }

  /**
   * A FROM item of `level`, after the FROM items `before` it. The ON condition of a join is a condition and a filter;
   * the joined items are not. As in Postgres, a subquery not marked LATERAL sees the levels around this one but none of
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
      this.walkAll(stepsAt(level, [item.node('quals')], [this.used, this.conditions, this.filters]));
    } else if (item.is('RangeSubselect') && item.fields.lateral !== true) {
      this.walk({ node: item, level: beside, sinks: [this.used] });
    } else {
      // A function in FROM sees the items before it whether or not it is marked LATERAL.
      const lateral: Level = { scopes: [...beside.scopes, scopeOf(before, level.ctes)], ctes: level.ctes };
      this.walk({ node: item, level: lateral, sinks: [this.used] });
    }
  }

  /**
   * A column reference. A single name is placed by the catalog among the tables of its level, or of the innermost level
   * around it that has the column.
   */
  private columnRef(node: AstNode, level: Level, sinks: readonly Found[]): void {
    // A column outside every SelectStmt (in an UPDATE, say) is not collected.
    const scope = level.scopes.at(-1);
    const fields = node.nodes('fields').map((field) => (field.is('String') ? (field.string('sval') ?? '') : '*'));
    const [first, second, third] = fields;
    if (!scope || first === undefined || first === '*') {
      return;
    }
    if (fields.length === 1) {
      const scopes = level.scopes.toReversed().map((levelScope) => levelScope.candidate);
      for (const found of sinks) {
        found.unresolved.push({ column: first, scopes });
      }
    } else if (fields.length === 2 && second !== undefined && second !== '*') {
      // Qualified column (e.g., u.name), possibly of an enclosing query (a correlated reference).
      this.credit(level, [first], second, sinks);
    } else if (fields.length === 3 && second !== undefined && third !== undefined && third !== '*') {
      // Schema-qualified column (s.t.name).
      this.credit(level, [first, second], third, sinks);
    }
  }

  /** Records `column` under the table `qualifier` names, when a scope has one. */
  private credit(level: Level, qualifier: readonly string[], column: string, sinks: readonly Found[]): void {
    const table = tableForQualifier(level.scopes, qualifier);
    if (table !== undefined) {
      for (const found of sinks) {
        addColumn(found.columns, table, column);
      }
    }
  }
}
