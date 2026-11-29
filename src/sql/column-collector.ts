import { AstNode, Visitor } from './pg-ast.ts';

/** Extracts table aliases and names from the SQL AST. */
export class TableAliasVisitor extends Visitor {
  readonly aliases = new Map<string, string>();
  readonly tables = new Set<string>();

  /** Visit table references, including those in FROM clause. */
  visitRangeVar(_ancestors: readonly AstNode[], node: AstNode): void {
    const relname = node.string('relname');
    if (relname !== undefined) {
      this.tables.add(relname);
    }
    const aliasname = node.node('alias')?.string('aliasname');
    if (aliasname !== undefined) {
      this.aliases.set(aliasname, relname ?? 'None');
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
  aliases: ReadonlyMap<string, string>;
  tables: ReadonlySet<string>;
}

/** A target-list alias: the aliased expression and the query level that defines it. */
export interface ColumnAlias {
  level: number;
  node: AstNode | undefined;
}

/**
 * The tables and table aliases under `roots`, such as a SelectStmt's FROM items. Each root is walked on its own, so the
 * tables keep root order (one walk over the list would reach a top-level table before a subquery's), and the first
 * table is the one an unqualified column is attributed to.
 */
export function scopeOf(roots: readonly AstNode[]): Scope {
  const aliasVisitor = new TableAliasVisitor();
  for (const root of roots) {
    aliasVisitor.visit(root);
  }
  return { tables: aliasVisitor.tables, aliases: aliasVisitor.aliases };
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

/** Adds `column` to the set of `table` in a by-table column map. */
export function addColumn(columns: Map<string, Set<string>>, table: string, column: string): void {
  let set = columns.get(table);
  if (!set) {
    set = new Set<string>();
    columns.set(table, set);
  }
  set.add(column);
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
  private readonly contextStack: Scope[] = [];
  private insideSelect: boolean;
  private readonly columnAliases = new Map<string, ColumnAlias>();
  private currentQueryLevel: number;

  constructor() {
    super();
    this.insideSelect = false;
    this.currentQueryLevel = 0;
  }

  /** Visit a SelectStmt node and process its targetList for column aliases. */
  visitSelectStmt(_ancestors: readonly AstNode[], node: AstNode): void {
    this.insideSelect = true;
    this.currentQueryLevel += 1;
    const queryLevel = this.currentQueryLevel;

    this.contextStack.push(scopeOf(node.nodes('fromClause')));

    // First pass: collect column aliases from targetList
    collectColumnAliases(node, queryLevel, this.columnAliases);

    // Second pass: process the rest of the query
    this.processQueryClauses(node);

    this.contextStack.pop();
    this.insideSelect = false;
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
  visitColumnRef(_ancestors: readonly AstNode[], node: AstNode): void {
    if (!this.insideSelect) {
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

    const scope = this.contextStack.at(-1) ?? {
      tables: new Set<string>(),
      aliases: new Map<string, string>(),
    };

    if (fields.length === 2 && first !== undefined && second !== undefined) {
      // Qualified column (e.g., u.name)
      addColumn(this.columns, scope.aliases.get(first) ?? first, second);
    } else if (fields.length === 1 && first !== undefined) {
      // Unqualified column. Python's `_column_exists` placeholder always
      // answers yes, so with several tables the first one claims the column.
      const [table] = scope.tables;
      if (table !== undefined) {
        addColumn(this.columns, table, first);
      }
    }
  }

  /** Visit an A_Expr node (arithmetic or comparison expression). */
  visitAExpr(_ancestors: readonly AstNode[], node: AstNode): void {
    if (!this.insideSelect) {
      return;
    }
    const lexpr = node.operand('lexpr');
    if (lexpr) {
      this.visit(lexpr);
      if (lexpr instanceof AstNode && lexpr.is('SelectStmt')) {
        this.visitInScope(lexpr);
      }
    }

    const rexpr = node.operand('rexpr');
    if (rexpr) {
      if (rexpr instanceof AstNode && rexpr.is('SelectStmt')) {
        this.visitInScope(rexpr);
      } else {
        this.visit(rexpr);
      }
    }

    // The Python source compares `kind == 0` (its comment says IN), which is
    // AEXPR_OP; the behaviour is kept.
    if (node.string('kind') === 'AEXPR_OP' && rexpr instanceof AstNode && rexpr.is('SelectStmt')) {
      this.visitInScope(rexpr);
    }
  }

  private visitInScope(subquery: AstNode): void {
    this.contextStack.push(scopeOf([subquery]));
    this.visit(subquery);
    this.contextStack.pop();
  }

  /** Visit a JoinExpr node to handle JOIN conditions. */
  visitJoinExpr(_ancestors: readonly AstNode[], node: AstNode): void {
    if (!this.insideSelect) {
      return;
    }
    this.visit(node.node('larg'));
    this.visit(node.node('rarg'));
    this.visit(node.node('quals'));
  }

  /** Visit a SortBy node (ORDER BY expression). */
  visitSortBy(_ancestors: readonly AstNode[], node: AstNode): void {
    if (this.insideSelect) {
      this.visit(node.node('node'));
    }
  }
}
