import type { CatalogColumns, ColumnReference } from './catalog-columns.ts';
import type { ParameterUse } from './parameter-uses.ts';
import { parameterUse, ParameterUses } from './parameter-uses.ts';
import type { AstNode } from './pg-ast.ts';
import type { Level } from './query-scope.ts';
import { fromItemLevel, isCteReference, levelsOf, referenceAt, scopeOf, targetAt, withScope } from './query-scope.ts';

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

/** The role a column has once `b` is added to what is known of it. */
export function strongerRole(a: ColumnRole | undefined, b: ColumnRole): ColumnRole {
  return a !== undefined && compareRoles(a, b) < 0 ? a : b;
}

/** Table, then column, to the strongest role a statement gives it. */
export type TableColumns = ReadonlyMap<string, ReadonlyMap<string, ColumnRole>>;

/** A column reference and the role of the place it was found in. */
interface Found {
  readonly reference: ColumnReference;
  readonly role: ColumnRole;
}

/** The columns a statement uses, with unqualified ones placed by the catalog. */
export async function collectColumns(stmt: AstNode, catalog: CatalogColumns): Promise<TableColumns> {
  const walk = new ColumnWalk();
  walk.statement(stmt);
  // Qualified references go first. The order of the tables is the order of the advisor's candidates.
  const found = walk.found.toSorted((a, b) => Number('scopes' in a.reference) - Number('scopes' in b.reference));
  const owners = await catalog.resolve(found.map(({ reference }) => reference));
  const columns = new Map<string, Map<string, ColumnRole>>();
  for (const { reference, role } of found) {
    for (const table of owners.get(reference) ?? []) {
      let roles = columns.get(table);
      if (!roles) {
        roles = new Map();
        columns.set(table, roles);
      }
      roles.set(reference.column, strongerRole(roles.get(reference.column), role));
    }
  }
  return columns;
}

/** The parameters of a statement, one entry per location in ascending order, their columns placed by the catalog. */
export async function collectParameters(stmt: AstNode, catalog: CatalogColumns): Promise<ParameterUse[]> {
  const walk = new ColumnWalk();
  walk.statement(stmt);
  const parameters = [...walk.parameters.found.values()].toSorted((a, b) => a.location - b.location);
  const owners = await catalog.resolve(parameters.flatMap((parameter) => parameter.column?.references ?? []));
  return parameters.map((parameter) => parameterUse(parameter, owners));
}

/** The relnames of the tables a statement reads, without the references to a CTE visible where they are written. */
export function tablesRead(stmt: AstNode): ReadonlySet<string> {
  const walk = new ColumnWalk();
  walk.statement(stmt);
  return walk.tables;
}

const OUTSIDE: Level = { scopes: [], ctes: new Map() };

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
 * One recursive walk over a statement. Each SelectStmt is walked once, with the scopes of the levels around it; the
 * columns of its WHERE, JOIN and HAVING are filters, those of ORDER BY sort, and those of its select list, other FROM
 * content, GROUP BY, DISTINCT and WINDOW are used (`ColumnRole`). A column a filter compares for equality
 * (`comparesForEquality`) is an equality. A target-list alias or position is resolved only in its own level's
 * ORDER BY and DISTINCT ON, as Postgres does; everywhere else a single name is an input column.
 *
 * Each node reached is offered to `ParameterUses`, which records every ParamRef once.
 */
class ColumnWalk {
  readonly found: Found[] = [];
  readonly tables = new Set<string>();
  readonly parameters = new ParameterUses();

  /** Walks a statement; one that is no SelectStmt contributes the SelectStmts inside it. */
  statement(stmt: AstNode): void {
    this.walk(stmt, OUTSIDE, undefined);
  }

  /**
   * Walks each present node in order. `role` is that of the column references in it, undefined when they are not
   * collected.
   */
  private walkAll(nodes: readonly (AstNode | undefined)[], level: Level, role: ColumnRole | undefined): void {
    for (const node of nodes) {
      if (node) {
        this.walk(node, level, role);
      }
    }
  }

  /** Walks a node, walking each SelectStmt reached as a query level inside `level`. */
  private walk(node: AstNode, level: Level, role: ColumnRole | undefined): void {
    this.parameters.claim(node, level);
    if (node.is('SelectStmt')) {
      this.select(node, level);
    } else if (node.is('ColumnRef')) {
      this.columnRef(node, level, role);
    } else if (node.is('RangeVar')) {
      this.rangeVar(node, level);
    } else if (role === 'filter' && comparesForEquality(node)) {
      // Only a column that is itself an operand is compared for equality, not one inside an operand's expression.
      for (const child of node.children()) {
        this.walk(child, level, child.is('ColumnRef') ? 'equality' : role);
      }
    } else if (node.is('WithClause')) {
      for (const body of withScope(node, level).bodies) {
        this.walk(body.cte, body.level, role);
      }
    } else {
      // A WITH on a data-modifying statement makes its CTEs visible to the whole statement but its own WITH clause.
      const withClause = node.node('withClause');
      const inner: Level = withClause ? { ...level, ctes: withScope(withClause, level).ctes } : level;
      for (const child of node.children()) {
        this.walk(child, child.is('WithClause') ? level : inner, role);
      }
    }
  }

  /** Walks the clauses of a SelectStmt, then its other fields, which only subqueries can be in. */
  private select(select: AstNode, outer: Level): void {
    const { level, beside } = levelsOf(select, outer);
    const fromItems = select.nodes('fromClause');
    const targets = select.nodes('targetList');
    const aliases = new Map<string, AstNode>();
    for (const target of targets) {
      const name = target.string('name');
      const expression = target.node('val');
      if (name && expression) {
        aliases.set(name, expression);
      }
      this.walkAll([expression], level, 'used');
    }
    // ORDER BY and DISTINCT ON read a single name as the output column of that name first, and an integer as the
    // output column at that position: its expression counts.
    const outputFirst = (node: AstNode | undefined): AstNode | undefined => {
      const name = singleName(node);
      const named = name === undefined ? undefined : aliases.get(name);
      return named ?? targetAt(targets, position(node)) ?? node;
    };
    this.walkAll([select.node('whereClause')], level, 'filter');
    for (const [index, item] of fromItems.entries()) {
      this.fromItem(item, level, beside, fromItems.slice(0, index));
    }
    this.walkAll(select.nodes('groupClause'), level, 'used');
    this.walkAll(select.nodes('distinctClause').map(outputFirst), level, 'used');
    this.walkAll(select.nodes('windowClause'), level, 'used');
    this.walkAll([select.node('havingClause')], level, 'filter');
    for (const sortItem of select.nodes('sortClause')) {
      this.parameters.claim(sortItem, level);
      this.walkAll([outputFirst(sortItem.node('node'))], level, 'sort');
    }

    // The WITH clause sees the CTEs around it (the walk adds its own per CTE body).
    const nested = [...select.nodes('valuesLists'), select.node('limitOffset'), select.node('limitCount')];
    this.walkAll(nested, beside, undefined);
    this.walkAll([select.node('withClause')], outer, undefined);
    this.walkAll([select.node('larg'), select.node('rarg')], beside, undefined);
  }

  /**
   * A FROM item of `level`, after the FROM items `before` it. The ON condition of a join is a filter; the joined items
   * are not.
   */
  private fromItem(item: AstNode, level: Level, beside: Level, before: readonly AstNode[]): void {
    if (item.is('JoinExpr')) {
      this.parameters.claim(item, level);
      const left = item.node('larg');
      const right = item.node('rarg');
      if (left) {
        this.fromItem(left, level, beside, before);
      }
      if (right) {
        this.fromItem(right, level, beside, left ? [...before, left] : before);
      }
      this.walkAll([item.node('quals')], level, 'filter');
    } else {
      const itemLevel = fromItemLevel(item, beside, () => scopeOf(before, beside));
      this.walk(item, itemLevel, 'used');
    }
  }

  /**
   * A column reference. A single name is placed by the catalog among the tables of its level, or of the innermost level
   * around it that has the column.
   */
  private columnRef(node: AstNode, level: Level, role: ColumnRole | undefined): void {
    // A column outside every SelectStmt (in an UPDATE, say) is not collected.
    const reference = referenceAt(node, level);
    if (role !== undefined && reference) {
      this.found.push({ reference, role });
    }
  }

  /** Records the table a RangeVar names, unless it reads a CTE. */
  private rangeVar(node: AstNode, level: Level): void {
    const relname = node.string('relname');
    if (relname !== undefined && !isCteReference(node, level.ctes)) {
      this.tables.add(relname);
    }
  }
}
