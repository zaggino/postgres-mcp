import type { ColumnAlias, Scope } from '../sql/bind-params.ts';
import { addColumn, collectColumnAliases, selectScope, stringList } from '../sql/bind-params.ts';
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
  inCondition = false;
  private readonly scopes: Scope[] = [];
  private queryLevel = 0;

  /**
   * Visit a SelectStmt node, focusing on condition-related clauses while still
   * collecting column aliases.
   */
  visitSelectStmt(_ancestors: readonly AstNode[], node: AstNode): void {
    this.queryLevel += 1;
    this.scopes.push(selectScope(node));

    // First pass: collect column aliases from targetList
    collectColumnAliases(node, this.queryLevel, this.conditionAliases);

    // Process WHERE clause
    const whereClause = node.node('whereClause');
    if (whereClause) {
      this.inConditionDo(() => {
        this.visit(whereClause);
      });
    }

    // Process JOIN conditions in fromClause
    for (const item of node.nodes('fromClause')) {
      const quals = item.is('JoinExpr') ? item.node('quals') : undefined;
      if (quals) {
        this.inConditionDo(() => {
          this.visit(quals);
        });
      }
    }

    // Process HAVING clause, which may reference aliases
    const havingClause = node.node('havingClause');
    if (havingClause) {
      this.inConditionDo(() => {
        this.processNodeWithAliases(havingClause);
      });
    }

    // Process ORDER BY clause, also important for indexes
    const sortClause = node.nodes('sortClause');
    if (sortClause.length > 0) {
      this.inConditionDo(() => {
        for (const sortItem of sortClause) {
          this.processNodeWithAliases(sortItem.node('node'));
        }
      });
    }

    // GROUP BY is deliberately not treated as a condition.

    this.scopes.pop();
    this.queryLevel -= 1;
  }

  private inConditionDo(action: () => void): void {
    const cached = this.inCondition;
    this.inCondition = true;
    action();
    this.inCondition = cached;
  }

  /** Process a node, resolving any column aliases it contains. */
  processNodeWithAliases(node: AstNode | undefined): void {
    if (!node) {
      return;
    }

    // If the node is a column reference, it might be an alias
    if (node.is('ColumnRef')) {
      const fields = stringList(node, 'fields');
      const [colName] = fields;
      if (fields.length === 1 && colName !== undefined) {
        const aliasInfo = this.conditionAliases.get(colName);
        // Process the original expression instead
        if (aliasInfo && aliasInfo.level === this.queryLevel) {
          this.visit(aliasInfo.node);
          return;
        }
      }
    }

    this.visit(node);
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

    const fields = stringList(node, 'fields');
    const [first, second] = fields;

    // Check if this is a reference to a column alias
    if (fields.length === 1 && first !== undefined) {
      const aliasInfo = this.conditionAliases.get(first);
      if (aliasInfo) {
        if (aliasInfo.level === this.queryLevel) {
          this.inCondition = true;
          this.visit(aliasInfo.node);
        }
        return;
      }
    }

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
