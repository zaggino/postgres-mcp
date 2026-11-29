import type { ColumnAlias, Scope, UnresolvedColumn } from '../sql/column-collector.ts';
import {
  addColumn,
  addUnresolved,
  aliasOf,
  collectColumnAliases,
  CteVisibility,
  inNestedSelect,
  scopeOf,
} from '../sql/column-collector.ts';
import type { AstNode } from '../sql/pg-ast.ts';
import { Visitor } from '../sql/pg-ast.ts';

/** The ON/USING conditions of every join in a FROM item, however the joins nest. */
function joinQuals(item: AstNode | undefined): (AstNode | undefined)[] {
  if (!item?.is('JoinExpr')) {
    return [];
  }
  return [item.node('quals'), ...joinQuals(item.node('larg')), ...joinQuals(item.node('rarg'))];
}

/**
 * Collects the columns used in WHERE, JOIN, HAVING and ORDER BY conditions, by
 * table, resolving column aliases to the expressions they name.
 */
export class ConditionColumnCollector extends Visitor {
  /** Columns used in conditions, by table. */
  readonly conditionColumns = new Map<string, Set<string>>();
  /** Unqualified columns used in conditions, which belong to one of the tables of their scope. */
  readonly unresolved: UnresolvedColumn[] = [];
  /** Target-list aliases seen so far, by name. */
  readonly conditionAliases = new Map<string, ColumnAlias>();
  private inCondition = false;
  /** One scope per SelectStmt being visited; their count is the query level. */
  private readonly scopes: Scope[] = [];
  private readonly cteVisibility = new CteVisibility();

  /**
   * Visit a SelectStmt node: collect its column aliases, then visit its
   * conditions (WHERE, JOIN quals, HAVING, ORDER BY) in a condition context.
   * GROUP BY is deliberately not treated as a condition.
   */
  visitSelectStmt(ancestors: readonly AstNode[], node: AstNode): void {
    this.scopes.push(scopeOf(node.nodes('fromClause'), this.cteVisibility.enter(ancestors, node)));
    collectColumnAliases(node, this.scopes.length, this.conditionAliases);

    const conditions = [
      node.node('whereClause'),
      ...node.nodes('fromClause').flatMap((item) => joinQuals(item)),
      node.node('havingClause'),
      ...node.nodes('sortClause').map((sortItem) => sortItem.node('node')),
    ];
    const wasInCondition = this.inCondition;
    this.inCondition = true;
    for (const condition of conditions) {
      this.visit(condition);
    }
    this.inCondition = wasInCondition;

    this.scopes.pop();
    this.cteVisibility.leave();
  }

  /**
   * Process column references, but only in a condition context. A reference to
   * a column alias processes the aliased expression instead.
   */
  visitColumnRef(ancestors: readonly AstNode[], node: AstNode): void {
    // A reference below a nested SelectStmt belongs to that subquery, whose own visit collects its conditions.
    const scope = this.inCondition && !inNestedSelect(ancestors) ? this.scopes.at(-1) : undefined;
    if (!scope) {
      return;
    }

    const alias = aliasOf(node, this.conditionAliases);
    if (alias) {
      if (alias.level === this.scopes.length) {
        this.visit(alias.node);
      }
      return;
    }

    const fields = node.strings('fields');
    const [first, second] = fields;
    if (fields.length === 2 && first !== undefined && second !== undefined) {
      // Table.column format: resolve alias to the actual table. A derived table or CTE has its columns collected
      // in its own subquery's scope.
      if (scope.derived.has(first) && !scope.aliases.has(first)) {
        return;
      }
      addColumn(this.conditionColumns, scope.aliases.get(first) ?? first, second);
    } else if (fields.length === 1 && first !== undefined) {
      addUnresolved(this.unresolved, first, scope);
    }
  }
}
