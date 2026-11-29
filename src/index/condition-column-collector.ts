import type { ColumnAlias, Scope } from '../sql/column-collector.ts';
import { addColumn, aliasOf, collectColumnAliases, scopeOf } from '../sql/column-collector.ts';
import type { AstNode } from '../sql/pg-ast.ts';
import { Visitor } from '../sql/pg-ast.ts';

/**
 * Collects the columns used in WHERE, JOIN, HAVING and ORDER BY conditions, by
 * table, resolving column aliases to the expressions they name.
 */
export class ConditionColumnCollector extends Visitor {
  /** Columns used in conditions, by table. */
  readonly conditionColumns = new Map<string, Set<string>>();
  /** Target-list aliases seen so far, by name. */
  readonly conditionAliases = new Map<string, ColumnAlias>();
  private inCondition = false;
  private readonly scopes: Scope[] = [];
  private queryLevel = 0;

  /**
   * Visit a SelectStmt node: collect its column aliases, then visit its
   * conditions (WHERE, JOIN quals, HAVING, ORDER BY) in a condition context.
   * GROUP BY is deliberately not treated as a condition.
   */
  visitSelectStmt(_ancestors: readonly AstNode[], node: AstNode): void {
    this.queryLevel += 1;
    this.scopes.push(scopeOf(node.nodes('fromClause')));
    collectColumnAliases(node, this.queryLevel, this.conditionAliases);

    const conditions = [
      node.node('whereClause'),
      ...node.nodes('fromClause').map((item) => (item.is('JoinExpr') ? item.node('quals') : undefined)),
      node.node('havingClause'),
      ...node.nodes('sortClause').map((sortItem) => sortItem.node('node')),
    ];
    const cached = this.inCondition;
    this.inCondition = true;
    for (const condition of conditions) {
      this.visit(condition);
    }
    this.inCondition = cached;

    this.scopes.pop();
    this.queryLevel -= 1;
  }

  /**
   * Process column references, but only in a condition context. A reference to
   * a column alias processes the aliased expression instead.
   */
  visitColumnRef(_ancestors: readonly AstNode[], node: AstNode): void {
    if (!this.inCondition) {
      return;
    }

    const scope = this.scopes.at(-1);
    if (!scope) {
      return;
    }

    const alias = aliasOf(node, this.conditionAliases);
    if (alias) {
      if (alias.level === this.queryLevel) {
        this.visit(alias.node);
      }
      return;
    }

    const fields = node.strings('fields');
    const [first, second] = fields;
    if (fields.length === 2 && first !== undefined && second !== undefined) {
      // Table.column format: resolve alias to the actual table
      addColumn(this.conditionColumns, scope.aliases.get(first) ?? first, second);
    } else if (fields.length === 1 && first !== undefined) {
      // Unqualified column: it is attributed to every table in scope, as the
      // column existence check is not backed by the catalog.
      for (const scopeTable of scope.tables) {
        // Skip schema qualification if present
        const dot = scopeTable.indexOf('.');
        const table = dot === -1 ? scopeTable : scopeTable.slice(dot + 1);
        addColumn(this.conditionColumns, table, first);
      }
    }
  }
}
