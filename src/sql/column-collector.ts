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
    for (const name of cteNamesOf(node)) {
      this.ctes.add(name);
    }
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
      this.aliases.set(aliasname, relname ?? 'None');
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
}

/** The tables a query level reads, and its table aliases resolved to table names. */
export interface Scope {
  readonly aliases: ReadonlyMap<string, string>;
  /** Derived-table aliases and CTE names (and aliases of CTEs) in this scope. */
  readonly derived: ReadonlySet<string>;
  readonly tables: ReadonlySet<string>;
}

/** The CTE names a SelectStmt's WITH clause defines. */
function cteNamesOf(select: AstNode): string[] {
  return (
    select
      .node('withClause')
      ?.nodes('ctes')
      .flatMap((cte) => cte.string('ctename') ?? []) ?? []
  );
}

/** What {@link CteVisibility} remembers of a SelectStmt: the CTE names it inherits, those it defines, and both. */
interface VisibleCtes {
  readonly inherited: ReadonlySet<string>;
  readonly own: readonly string[];
  readonly names: ReadonlySet<string>;
  readonly recursive: boolean;
}

/**
 * Tracks the CTE names visible at each SelectStmt: its own and those of the enclosing ones. A SelectStmt reached by
 * the outer walk's descent (a CTE body, a FROM subquery) finds them through its nearest SelectStmt ancestor; one
 * reached by a nested `visit` call, which starts a new walk, through the SelectStmt being processed. The body of a
 * non-recursive CTE sees the names its parent inherits plus the CTEs defined before it, not its own name or later
 * ones, so a table of the same name inside the body is the real table; in a recursive WITH every name is visible.
 */
export class CteVisibility {
  private readonly visible = new WeakMap<object, VisibleCtes>();
  private readonly stack: VisibleCtes[] = [];

  /** Enters `select` and returns the CTE names visible in it; pair with {@link leave}. */
  enter(ancestors: readonly AstNode[], select: AstNode): ReadonlySet<string> {
    const parent = ancestors.findLast((ancestor) => ancestor.is('SelectStmt'));
    const parentEntry = (parent && this.visible.get(parent.fields)) ?? this.stack.at(-1);
    const cte = ancestors.at(-1);
    let inherited = parentEntry?.names ?? new Set<string>();
    if (parentEntry && parent && cte?.is('CommonTableExpr') && !parentEntry.recursive) {
      const before = parentEntry.own.slice(0, cteNamesOf(parent).indexOf(cte.string('ctename') ?? ''));
      inherited = new Set([...parentEntry.inherited, ...before]);
    }
    const own = cteNamesOf(select);
    const names = own.length === 0 ? inherited : new Set([...inherited, ...own]);
    const entry = { inherited, own, names, recursive: select.node('withClause')?.fields.recursive === true };
    this.visible.set(select.fields, entry);
    this.stack.push(entry);
    return names;
  }

  leave(): void {
    this.stack.pop();
  }
}

/** A target-list alias: the aliased expression and the query level that defines it. */
export interface ColumnAlias {
  readonly level: number;
  readonly node: AstNode | undefined;
}

/**
 * The tables and table aliases under `roots`, such as a SelectStmt's FROM items. Each root is walked on its own, so the
 * tables keep root order (one walk over the list would reach a top-level table before a subquery's). `ctes` are the CTE names visible at that level.
 */
export function scopeOf(roots: readonly AstNode[], ctes: ReadonlySet<string> = new Set()): Scope {
  const aliasVisitor = new TableAliasVisitor(ctes);
  for (const root of roots) {
    aliasVisitor.visit(root);
  }
  return { tables: aliasVisitor.tables, aliases: aliasVisitor.aliases, derived: aliasVisitor.derived };
}

/** Records the named target-list entries of a SelectStmt as column aliases at `level`. */
export function collectColumnAliases(select: AstNode, level: number, into: Map<string, ColumnAlias>): void {
  for (const targetEntry of select.nodes('targetList')) {
    const colAlias = targetEntry.string('name');
    if (colAlias) {
      into.set(colAlias, { node: targetEntry.node('val'), level });
    }
  }
}

/**
 * Whether a node sits below a nested SelectStmt of the current walk. Such a node belongs to that subquery, whose own
 * `visitSelectStmt` collects it in the right scope; the walk that reached it from outside must not.
 */
export function inNestedSelect(ancestors: readonly AstNode[]): boolean {
  return ancestors.some((ancestor) => ancestor.is('SelectStmt'));
}

/**
 * The table a column qualifier names: the innermost scope of `scopes` (innermost last) that has it as a table alias or
 * a table decides, so a correlated reference reaches the enclosing query's table. Undefined for a derived-table or CTE
 * name, whose columns are collected in its own subquery's scope, and for a qualifier no scope knows: the walk that
 * holds the enclosing scope credits it.
 */
export function tableForQualifier(scopes: readonly Scope[], qualifier: string): string | undefined {
  for (const scope of scopes.toReversed()) {
    const aliased = scope.aliases.get(qualifier);
    if (aliased !== undefined) {
      return aliased;
    }
    if (scope.tables.has(qualifier)) {
      return qualifier;
    }
    if (scope.derived.has(qualifier)) {
      return undefined;
    }
  }
  return undefined;
}

/** Adds `column` to the set of `table` in a by-table column map. */
export function addColumn(columns: Map<string, Set<string>>, table: string, column: string): void {
  let set = columns.get(table);
  if (!set) {
    set = new Set<string>();
    columns.set(table, set);
  }
  set.add(column);
}

/** An unqualified column and the tables of the scope it appears in, one of which owns it; the catalog says which. */
export interface UnresolvedColumn {
  readonly column: string;
  readonly tables: readonly string[];
}

/** Records an unqualified column with the tables of `scope` as its candidates; an identical entry is kept once. */
export function addUnresolved(unresolved: UnresolvedColumn[], column: string, scope: Scope): void {
  const tables = [...scope.tables];
  const known = unresolved.some(
    (entry) =>
      entry.column === column && entry.tables.length === tables.length && entry.tables.every((t, i) => t === tables[i])
  );
  if (!known) {
    unresolved.push({ column, tables });
  }
}

/** The target-list alias a ColumnRef names, when it is a single name that is one. */
export function aliasOf(ref: AstNode, aliases: ReadonlyMap<string, ColumnAlias>): ColumnAlias | undefined {
  if (!ref.is('ColumnRef')) {
    return undefined;
  }
  const fields = ref.strings('fields');
  const [name] = fields;
  return fields.length === 1 && name !== undefined ? aliases.get(name) : undefined;
}

/**
 * Collects columns used in WHERE, JOIN, ORDER BY, GROUP BY, HAVING, and SELECT
 * clauses, with handling of column aliases.
 */
export class ColumnCollector extends Visitor {
  /** Collected columns, keyed by table. */
  readonly columns = new Map<string, Set<string>>();
  /** Unqualified columns, which belong to one of the tables of their scope. */
  readonly unresolved: UnresolvedColumn[] = [];
  private readonly contextStack: Scope[] = [];
  private insideSelect = false;
  private readonly cteVisibility = new CteVisibility();
  private readonly columnAliases = new Map<string, ColumnAlias>();
  private currentQueryLevel = 0;

  /** Visit a SelectStmt node and process its targetList for column aliases. */
  visitSelectStmt(ancestors: readonly AstNode[], node: AstNode): void {
    const wasInsideSelect = this.insideSelect;
    this.insideSelect = true;
    this.currentQueryLevel += 1;
    const queryLevel = this.currentQueryLevel;

    this.contextStack.push(scopeOf(node.nodes('fromClause'), this.cteVisibility.enter(ancestors, node)));

    // First pass: collect column aliases from targetList
    collectColumnAliases(node, queryLevel, this.columnAliases);

    // Second pass: process the rest of the query
    this.processQueryClauses(node);

    this.contextStack.pop();
    this.cteVisibility.leave();
    this.insideSelect = wasInsideSelect;
    this.currentQueryLevel -= 1;
  }

  private processQueryClauses(node: AstNode): void {
    for (const targetEntry of node.nodes('targetList')) {
      this.visit(targetEntry.node('val'));
    }

    this.visit(node.node('whereClause'));

    for (const fromItem of node.nodes('fromClause')) {
      this.visit(fromItem);
    }

    for (const clause of ['groupClause', 'distinctClause', 'windowClause']) {
      this.visit(node.nodes(clause));
    }

    this.visit(node.node('havingClause'));

    for (const sortItem of node.nodes('sortClause')) {
      this.processSortItem(sortItem);
    }
  }

  /** Process a sort item, resolving column aliases if needed. */
  private processSortItem(sortItem: AstNode): void {
    const sortNode = sortItem.node('node');
    const alias = sortNode && aliasOf(sortNode, this.columnAliases);
    this.visit(alias?.level === this.currentQueryLevel ? alias.node : sortNode);
  }

  /** Visit a ColumnRef node and collect column names, skipping aliases. */
  visitColumnRef(ancestors: readonly AstNode[], node: AstNode): void {
    if (!this.insideSelect || inNestedSelect(ancestors)) {
      return;
    }
    const refFields = node.nodes('fields');
    if (refFields.length === 0) {
      return;
    }
    const fields = refFields.map((field) => (field.is('String') ? (field.string('sval') ?? '') : '*'));

    // Skip collecting if this is a reference to a column alias
    const [first, second] = fields;
    if (fields.length === 1 && first !== undefined && (first === '*' || this.columnAliases.has(first))) {
      return;
    }
    if (fields.length === 2 && second === '*') {
      return;
    }

    // insideSelect is set only while a SelectStmt's scope is on the stack.
    const scope = this.contextStack.at(-1);
    if (!scope) {
      return;
    }

    if (fields.length === 2 && first !== undefined && second !== undefined) {
      // Qualified column (e.g., u.name), possibly of an enclosing query (a correlated reference).
      const table = tableForQualifier(this.contextStack, first);
      if (table !== undefined) {
        addColumn(this.columns, table, second);
      }
    } else if (fields.length === 1 && first !== undefined) {
      addUnresolved(this.unresolved, first, scope);
    }
  }
}
