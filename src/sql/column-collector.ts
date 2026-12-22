import type { CatalogColumns, ColumnReference } from './catalog-columns.ts';
import type { ParameterUse } from './parameter-uses.ts';
import { parameterUse, ParameterUses } from './parameter-uses.ts';
import type { AstNode } from './pg-ast.ts';
import type { Level } from './query-scope.ts';
import { isCteReference, levelsOf, referenceAt, scopeOf, targetAt, withScope } from './query-scope.ts';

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

/** The columns and parameters a statement uses, with unqualified columns placed by the catalog. */
export interface ColumnUsage {
  /** Table, then column, to the strongest role the statement gives it. */
  readonly columns: ReadonlyMap<string, ReadonlyMap<string, ColumnRole>>;
  /** One entry per parameter location, in ascending location. */
  readonly parameters: readonly ParameterUse[];
}

/** A column reference and the role of the place it was found in. */
interface Found {
  readonly reference: ColumnReference;
  readonly role: ColumnRole;
}

/** The columns and parameters of one statement, collected in one walk and resolved through `catalog`. */
export async function collectColumns(stmt: AstNode, catalog: CatalogColumns): Promise<ColumnUsage> {
  const walk = new ColumnWalk();
  walk.statement(stmt);
  // Qualified references go first. The order of the tables is the order of the advisor's candidates.
  const found = walk.found.toSorted((a, b) => Number('scopes' in a.reference) - Number('scopes' in b.reference));
  const parameters = [...walk.parameters.found.values()].toSorted((a, b) => a.location - b.location);
  // Resolved in the same call, after the column references, which alone make up `columns`.
  const compared = parameters.flatMap((parameter) => parameter.column?.references ?? []);
  const owners = await catalog.resolve([...found.map(({ reference }) => reference), ...compared]);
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
  return { columns, parameters: parameters.map((parameter) => parameterUse(parameter, owners)) };
}

/** The relnames of the tables a statement reads, without the references to a CTE visible where they are written. */
export function tablesRead(stmt: AstNode): ReadonlySet<string> {
  const walk = new ColumnWalk();
  walk.statement(stmt);
  return walk.tables;
}

/** A node to walk: its level and the role of the column references in it, undefined when they are not collected. */
interface Step {
  readonly level: Level;
  readonly node: AstNode;
  readonly role: ColumnRole | undefined;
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

/** One step per node of `nodes`, skipping absent ones. */
function stepsAt(level: Level, nodes: readonly (AstNode | undefined)[], role: ColumnRole | undefined): Step[] {
  return nodes.flatMap((node) => (node ? [{ node, level, role }] : []));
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
    this.walk({ node: stmt, level: OUTSIDE, role: undefined });
  }

  /** Walks each step in order. */
  private walkAll(steps: readonly Step[]): void {
    for (const step of steps) {
      this.walk(step);
    }
  }

  /** Walks a node, walking each SelectStmt reached as a query level inside the step's level. */
  private walk(step: Step): void {
    const { node, role } = step;
    this.parameters.claim(node, step.level);
    if (node.is('SelectStmt')) {
      this.select(node, step.level);
    } else if (node.is('ColumnRef')) {
      this.columnRef(node, step.level, role);
    } else if (node.is('RangeVar')) {
      this.rangeVar(node, step.level);
    } else if (role === 'filter' && comparesForEquality(node)) {
      // Only a column that is itself an operand is compared for equality, not one inside an operand's expression.
      for (const child of node.children()) {
        this.walk({ ...step, node: child, role: child.is('ColumnRef') ? 'equality' : role });
      }
    } else if (node.is('WithClause')) {
      for (const { cte, level } of withScope(node, step.level).bodies) {
        this.walk({ ...step, node: cte, level });
      }
    } else {
      // A WITH on a data-modifying statement makes its CTEs visible to the whole statement but its own WITH clause.
      const withClause = node.node('withClause');
      const inner: Level = withClause ? { ...step.level, ctes: withScope(withClause, step.level).ctes } : step.level;
      for (const child of node.children()) {
        this.walk({ ...step, node: child, level: child.is('WithClause') ? step.level : inner });
      }
    }
  }

  /** Walks the clauses of a SelectStmt, then its other fields, which only subqueries can be in. */
  private select(select: AstNode, outer: Level): void {
    const { level, beside } = levelsOf(select, outer);
    const fromItems = select.nodes('fromClause');
    const walk = (nodes: readonly (AstNode | undefined)[], role: ColumnRole): void => {
      this.walkAll(stepsAt(level, nodes, role));
    };

    const targets = select.nodes('targetList');
    const aliases = new Map<string, AstNode>();
    for (const target of targets) {
      const name = target.string('name');
      const expression = target.node('val');
      if (name && expression) {
        aliases.set(name, expression);
      }
      walk([expression], 'used');
    }
    // ORDER BY and DISTINCT ON read a single name as the output column of that name first, and an integer as the
    // output column at that position: its expression counts.
    const outputFirst = (node: AstNode | undefined): AstNode | undefined => {
      const name = singleName(node);
      const named = name === undefined ? undefined : aliases.get(name);
      return named ?? targetAt(targets, position(node)) ?? node;
    };
    walk([select.node('whereClause')], 'filter');
    for (const [index, item] of fromItems.entries()) {
      this.fromItem(item, level, beside, fromItems.slice(0, index));
    }
    walk(select.nodes('groupClause'), 'used');
    walk(select.nodes('distinctClause').map(outputFirst), 'used');
    walk(select.nodes('windowClause'), 'used');
    walk([select.node('havingClause')], 'filter');
    walk(
      select.nodes('sortClause').map((sortItem) => outputFirst(sortItem.node('node'))),
      'sort'
    );

    // The WITH clause sees the CTEs around it (the walk adds its own per CTE body).
    const nested = [...select.nodes('valuesLists'), select.node('limitOffset'), select.node('limitCount')];
    this.walkAll(stepsAt(beside, nested, undefined));
    this.walkAll(stepsAt(outer, [select.node('withClause')], undefined));
    this.walkAll(stepsAt(beside, [select.node('larg'), select.node('rarg')], undefined));
  }

  /**
   * A FROM item of `level`, after the FROM items `before` it. The ON condition of a join is a filter; the joined items
   * are not. As in Postgres, a subquery not marked LATERAL sees the levels around this one but none of
   * its sibling FROM items, and a LATERAL one sees the FROM items before it.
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
      this.walkAll(stepsAt(level, [item.node('quals')], 'filter'));
    } else if (item.is('RangeSubselect') && item.fields.lateral !== true) {
      this.walk({ node: item, level: beside, role: 'used' });
    } else {
      // A function in FROM sees the items before it whether or not it is marked LATERAL.
      const lateral: Level = { scopes: [...beside.scopes, scopeOf(before, beside)], ctes: level.ctes };
      this.walk({ node: item, level: lateral, role: 'used' });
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
