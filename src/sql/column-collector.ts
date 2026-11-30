import type { CatalogColumns } from './catalog-columns.ts';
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

/**
 * The tables and table aliases under `roots`, such as a SelectStmt's FROM items. Each root is walked on its own, so the
 * tables keep root order (one walk over the list would reach a top-level table before a subquery's). `ctes` are the CTE names visible at that level.
 */
function scopeOf(roots: readonly AstNode[], ctes: ReadonlySet<string>): Scope {
  const aliasVisitor = new TableAliasVisitor(ctes);
  for (const root of roots) {
    aliasVisitor.visit(root);
  }
  return { tables: aliasVisitor.tables, aliases: aliasVisitor.aliases, derived: aliasVisitor.derived };
}

/**
 * The table a column qualifier names: the innermost scope of `scopes` (innermost last) that has it as a table alias or
 * a table decides, so a correlated reference reaches the enclosing query's table. Undefined for a derived-table or CTE
 * name, whose columns are collected in its own subquery's scope, and for a qualifier no scope knows.
 */
function tableForQualifier(scopes: readonly Scope[], qualifier: string): string | undefined {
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

/** The columns a statement uses, by table, with unqualified ones placed by the catalog. */
export interface ColumnUsage {
  /** Every column the statement reads. */
  readonly used: Map<string, Set<string>>;
  /** The columns its WHERE, JOIN, HAVING and ORDER BY conditions read. */
  readonly conditions: Map<string, Set<string>>;
}

/** The columns of one statement, collected in one walk and resolved through `catalog`. */
export async function collectColumns(stmt: AstNode, catalog: CatalogColumns): Promise<ColumnUsage> {
  const walk = new ColumnWalk();
  walk.statement(stmt);
  return {
    used: await catalog.resolve(walk.used.columns, walk.used.unresolved),
    conditions: await catalog.resolve(walk.conditions.columns, walk.conditions.unresolved),
  };
}

/** Columns a walk found, before the catalog places the unqualified ones. */
interface FoundColumns {
  readonly columns: Map<string, Set<string>>;
  readonly unresolved: UnresolvedColumn[];
}

/** A target-list alias: the aliased expression and the query level (its count of scopes) that defines it. */
interface ColumnAlias {
  readonly level: number;
  readonly node: AstNode | undefined;
}

/** Where a walk is: the scopes of the query levels around it (innermost last) and the CTE names visible there. */
interface Level {
  readonly ctes: ReadonlySet<string>;
  readonly scopes: readonly Scope[];
}

/** What a column reference found at the current point counts toward. */
interface Recording {
  readonly condition: boolean;
  readonly used: boolean;
}

const OUTSIDE: Level = { scopes: [], ctes: new Set() };

/**
 * One recursive walk over a statement. Each SelectStmt is walked once, with the scopes of the levels around it; its
 * WHERE, JOIN, HAVING and ORDER BY count as conditions, and its select list, other FROM content, GROUP BY, DISTINCT and
 * WINDOW as used only. Target-list aliases are kept by name for the whole statement, the latest one winning.
 */
class ColumnWalk {
  readonly used: FoundColumns = { columns: new Map(), unresolved: [] };
  readonly conditions: FoundColumns = { columns: new Map(), unresolved: [] };
  private readonly aliases = new Map<string, ColumnAlias>();
  /** The aliases being expanded, so an alias whose expression names itself is not expanded again. */
  private readonly expanding = new Set<ColumnAlias>();

  /** Walks a statement; one that is no SelectStmt contributes the SelectStmts inside it. */
  statement(stmt: AstNode): void {
    this.selectsIn(stmt, OUTSIDE, true);
  }

  /** Walks the SelectStmts under `node` (itself included), each as a query level inside `outer`. */
  private selectsIn(node: AstNode | undefined, outer: Level, used: boolean): void {
    if (!node) {
      return;
    }
    if (node.is('SelectStmt')) {
      this.select(node, outer, used);
      return;
    }
    for (const child of node.children()) {
      this.selectsIn(child, outer, used);
    }
  }

  private select(select: AstNode, outer: Level, used: boolean): void {
    const own = cteNamesOf(select);
    const ctes = own.length === 0 ? outer.ctes : new Set([...outer.ctes, ...own]);
    const level: Level = { scopes: [...outer.scopes, scopeOf(select.nodes('fromClause'), ctes)], ctes };
    const depth = level.scopes.length;
    const plain: Recording = { used, condition: false };
    const condition: Recording = { used, condition: true };

    for (const target of select.nodes('targetList')) {
      const name = target.string('name');
      if (name) {
        this.aliases.set(name, { node: target.node('val'), level: depth });
      }
    }

    for (const target of select.nodes('targetList')) {
      this.expression(target.node('val'), level, plain);
    }
    this.expression(select.node('whereClause'), level, condition);
    for (const item of select.nodes('fromClause')) {
      this.fromItem(item, level, used);
    }
    for (const clause of ['groupClause', 'distinctClause', 'windowClause']) {
      for (const node of select.nodes(clause)) {
        this.expression(node, level, plain);
      }
    }
    this.expression(select.node('havingClause'), level, condition);
    for (const sortItem of select.nodes('sortClause')) {
      const node = sortItem.node('node');
      const alias = node && this.aliasNamed(node);
      if (alias?.level === depth) {
        this.expandAlias(alias, level, condition);
      } else {
        this.expression(node, level, condition);
      }
    }

    // A CTE body sees the levels around the WITH, not its FROM; a non-recursive one only the CTEs defined before it.
    const withClause = select.node('withClause');
    const recursive = withClause?.fields.recursive === true;
    for (const [index, cte] of (withClause?.nodes('ctes') ?? []).entries()) {
      const visible = recursive ? ctes : new Set([...outer.ctes, ...own.slice(0, index)]);
      this.selectsIn(cte.node('ctequery'), { scopes: outer.scopes, ctes: visible }, used);
    }
    // The arms of a set operation are query levels beside it, seeing its CTEs.
    for (const arm of ['larg', 'rarg']) {
      this.selectsIn(select.node(arm), { scopes: outer.scopes, ctes }, used);
    }
    // Columns elsewhere (VALUES, LIMIT) are not collected; subqueries there are.
    for (const node of [...select.nodes('valuesLists'), select.node('limitCount'), select.node('limitOffset')]) {
      this.selectsIn(node, level, used);
    }
  }

  /** A FROM item: the ON conditions of its joins are conditions, the rest (function arguments, say) is used only. */
  private fromItem(item: AstNode, level: Level, used: boolean): void {
    if (item.is('JoinExpr')) {
      for (const side of ['larg', 'rarg']) {
        const node = item.node(side);
        if (node) {
          this.fromItem(node, level, used);
        }
      }
      this.expression(item.node('quals'), level, { used, condition: true });
      return;
    }
    this.expression(item, level, { used, condition: false });
  }

  private expression(node: AstNode | undefined, level: Level, recording: Recording): void {
    if (!node) {
      return;
    }
    if (node.is('SelectStmt')) {
      this.select(node, level, recording.used);
      return;
    }
    if (node.is('ColumnRef')) {
      this.columnRef(node, level, recording);
      return;
    }
    for (const child of node.children()) {
      this.expression(child, level, recording);
    }
  }

  /**
   * A column reference. A single name that is a target-list alias is no column: in a condition of the level that
   * defines it, its expression counts as a condition instead.
   */
  private columnRef(node: AstNode, level: Level, recording: Recording): void {
    const scope = level.scopes.at(-1);
    const fields = node.nodes('fields').map((field) => (field.is('String') ? (field.string('sval') ?? '') : '*'));
    const [first, second] = fields;
    if (!scope || first === undefined || first === '*') {
      return;
    }
    if (fields.length === 1) {
      const alias = this.aliases.get(first);
      if (alias) {
        if (recording.condition && alias.level === level.scopes.length) {
          this.expandAlias(alias, level, { used: false, condition: true });
        }
        return;
      }
      const tables = [...scope.tables];
      this.record(recording, (found) => {
        found.unresolved.push({ column: first, tables });
      });
    } else if (fields.length === 2 && second !== undefined && second !== '*') {
      // Qualified column (e.g., u.name), possibly of an enclosing query (a correlated reference).
      const table = tableForQualifier(level.scopes, first);
      if (table !== undefined) {
        this.record(recording, (found) => {
          addColumn(found.columns, table, second);
        });
      }
    }
  }

  private expandAlias(alias: ColumnAlias, level: Level, recording: Recording): void {
    if (this.expanding.has(alias)) {
      return;
    }
    this.expanding.add(alias);
    this.expression(alias.node, level, recording);
    this.expanding.delete(alias);
  }

  /** The target-list alias a ColumnRef names, when it is a single name that is one. */
  private aliasNamed(ref: AstNode): ColumnAlias | undefined {
    if (!ref.is('ColumnRef')) {
      return undefined;
    }
    const fields = ref.strings('fields');
    const [name] = fields;
    return fields.length === 1 && name !== undefined ? this.aliases.get(name) : undefined;
  }

  private record(recording: Recording, add: (found: FoundColumns) => void): void {
    if (recording.used) {
      add(this.used);
    }
    if (recording.condition) {
      add(this.conditions);
    }
  }
}
