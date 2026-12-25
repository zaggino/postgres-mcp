import type { JsonObject } from '../json.ts';
import type { CatalogColumns, ColumnReference } from './catalog-columns.ts';
import type { ParameterUse } from './parameter-uses.ts';
import { parameterUse, ParameterUses } from './parameter-uses.ts';
import type { AstNode } from './pg-ast.ts';
import type { FromStep, Level } from './query-scope.ts';
import {
  isCteReference,
  isWrite,
  levelsOf,
  levelsOfWrite,
  namedExpressions,
  OUTSIDE,
  referenceAt,
} from './query-scope.ts';

/**
 * What a statement does with a column, strongest first. `equality`: a WHERE, JOIN, HAVING or MERGE ON condition compares
 * it for equality (`comparesForEquality`), so an index can lead with it. `filter`: such a condition reads it some other
 * way. `sort`: ORDER BY reads it. `used`: the statement reads it elsewhere.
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
  const walk = walked(stmt);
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
  const uses = new ParameterUses();
  walked(stmt, (node, level) => {
    uses.claim(node, level);
  });
  const parameters = [...uses.found.values()].toSorted((a, b) => a.location - b.location);
  const owners = await catalog.resolve(parameters.flatMap((parameter) => parameter.column?.references ?? []));
  return parameters.map((parameter) => parameterUse(parameter, owners));
}

/** The relnames of the tables a statement reads, without the references to a CTE visible where they are written. */
export function tablesRead(stmt: AstNode): ReadonlySet<string> {
  return walked(stmt).tables;
}

/** Is called with each node of a statement that reads something, and the query level it is at. */
type VisitNode = (node: AstNode, level: Level) => void;

/**
 * Calls `visit` with each node of a statement that reads something, and its query level. An ORDER BY or DISTINCT ON item
 * that names an output column is passed over for the expression it names.
 */
export function visitNodes(stmt: AstNode, visit: VisitNode): void {
  walked(stmt, visit);
}

/** The walk over a whole statement. It calls `visit` with each node. */
function walked(stmt: AstNode, visit?: VisitNode): ColumnWalk {
  const walk = new ColumnWalk(visit);
  walk.statement(stmt);
  return walk;
}

/**
 * Whether a node compares its operands for equality: `=`, `IN` or `= ANY`, over a list, an array or a subquery. Only a
 * direct column operand counts, so the columns of an IN list (`b` and `c` in `a IN (b, c)`) do not.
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

/**
 * One recursive walk over a statement. Each SelectStmt is walked once, with the scopes of the levels around it; the
 * columns of its WHERE, JOIN and HAVING are filters, those of ORDER BY sort, and those of its select list, other FROM
 * content, GROUP BY, DISTINCT and WINDOW are used (`ColumnRole`). A column a filter compares for equality
 * (`comparesForEquality`) is an equality. A target-list alias or position is resolved only in its own level's
 * ORDER BY and DISTINCT ON, as Postgres does; everywhere else a single name is an input column.
 *
 * In an UPDATE, DELETE, INSERT or MERGE, the columns of WHERE, JOIN and the MERGE ON are filters, those of SET,
 * RETURNING and the WHEN clauses are used, and those of ON CONFLICT have no role.
 *
 * The `VisitNode` given is called with each node reached.
 */
class ColumnWalk {
  readonly found: Found[] = [];
  readonly tables = new Set<string>();
  private readonly visit: VisitNode | undefined;
  /** The `fields` of the SelectStmts walked. */
  private readonly selects = new Set<JsonObject>();

  constructor(visit: VisitNode | undefined) {
    this.visit = visit;
  }

  /** Walks a statement; one that neither reads nor writes rows contributes the statements inside it. */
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

  /** Walks a node, walking each SelectStmt or data-modifying statement reached as a query level inside `level`. */
  private walk(node: AstNode, level: Level, role: ColumnRole | undefined): void {
    this.visit?.(node, level);
    if (node.is('SelectStmt')) {
      this.select(node, level);
    } else if (isWrite(node)) {
      this.write(node, level);
    } else if (node.is('ColumnRef')) {
      this.columnRef(node, level, role);
    } else if (node.is('RangeVar')) {
      this.rangeVar(node, level.ctes);
    } else if (role === 'filter' && comparesForEquality(node)) {
      // Only a column that is itself an operand is compared for equality, not one inside an operand's expression.
      for (const child of node.children()) {
        this.walk(child, level, child.is('ColumnRef') ? 'equality' : role);
      }
    } else {
      this.walkAll(node.children(), level, role);
    }
  }

  /** Walks the clauses of a SelectStmt, then its other fields, which only subqueries can be in. */
  private select(select: AstNode, outer: Level): void {
    // ORDER BY and DISTINCT ON reach a target again through its alias. A subquery in it has the roles of its own
    // clauses, so a second walk adds nothing, and it would double the work at every level of nesting.
    if (this.selects.has(select.fields)) {
      return;
    }
    this.selects.add(select.fields);
    const { level, beside, bodies, from } = levelsOf(select, outer);
    const targets = select.nodes('targetList');
    for (const target of targets) {
      this.walkAll([target.node('val')], level, 'used');
    }
    this.walkAll([select.node('whereClause')], level, 'filter');
    this.walkFrom(from, level);
    this.walkAll(select.nodes('groupClause'), level, 'used');
    this.walkAll(namedExpressions(targets, select.nodes('distinctClause')), level, 'used');
    this.walkAll(select.nodes('windowClause'), level, 'used');
    this.walkAll([select.node('havingClause')], level, 'filter');
    const sortItems = select.nodes('sortClause');
    for (const sortItem of sortItems) {
      this.visit?.(sortItem, level);
    }
    const sorted = sortItems.flatMap((sortItem) => sortItem.node('node') ?? []);
    this.walkAll(namedExpressions(targets, sorted), level, 'sort');

    const nested = [...select.nodes('valuesLists'), select.node('limitOffset'), select.node('limitCount')];
    this.walkAll(nested, beside, undefined);
    for (const body of bodies) {
      this.walk(body.cte, body.level, undefined);
    }
    this.walkAll([select.node('larg'), select.node('rarg')], beside, undefined);
  }

  /** Walks the clauses of a write (`isWrite`). */
  private write(stmt: AstNode, outer: Level): void {
    const { level, target, conflict, beside, bodies, from } = levelsOfWrite(stmt, outer);
    const relation = stmt.node('relation');
    if (relation) {
      this.visit?.(relation, level);
      // An INSERT reads no row of its target. A CTE with the target's name does not hide the table.
      if (!stmt.is('InsertStmt')) {
        this.rangeVar(relation, OUTSIDE.ctes);
      }
    }
    this.walkAll([stmt.node('whereClause'), stmt.node('joinCondition')], level, 'filter');
    this.walkFrom(from, level);
    this.walkValues([...stmt.nodes('cols'), ...stmt.nodes('targetList')], level, 'used');
    for (const when of stmt.nodes('mergeWhenClauses')) {
      const whenLevel = when.string('matchKind') === 'MERGE_WHEN_NOT_MATCHED_BY_SOURCE' ? target : level;
      this.visit?.(when, whenLevel);
      this.walkAll([when.node('condition')], whenLevel, 'used');
      this.walkValues([...when.nodes('targetList'), ...when.nodes('values')], whenLevel, 'used');
    }
    const onConflict = stmt.node('onConflictClause');
    if (onConflict) {
      // An index candidate cannot help ON CONFLICT, but the parameters of its conditions need their columns.
      this.visit?.(onConflict, conflict);
      this.walkAll([onConflict.node('infer'), onConflict.node('whereClause')], conflict, undefined);
      this.walkValues(onConflict.nodes('targetList'), conflict, undefined);
    }
    this.walkValues([stmt.node('returningClause')], level, 'used');
    this.walkAll([stmt.node('selectStmt')], beside, undefined);
    for (const body of bodies) {
      this.walk(body.cte, body.level, undefined);
    }
  }

  /** Walks the expressions of the values a write stores or returns. */
  private walkValues(nodes: readonly (AstNode | undefined)[], level: Level, role: ColumnRole | undefined): void {
    this.walkAll(nodes, { ...level, computesValues: true }, role);
  }

  /** Walks the steps of a FROM clause written at `level`. The ON condition of a join is a filter; its items are not. */
  private walkFrom(from: readonly FromStep[], level: Level): void {
    for (const step of from) {
      if ('join' in step) {
        this.visit?.(step.join, level);
        this.walkAll([step.join.node('quals')], level, 'filter');
      } else {
        this.walk(step.item, step.level, 'used');
      }
    }
  }

  /**
   * A column reference. A single name is placed by the catalog among the tables of its level, or of the innermost level
   * around it that has the column.
   */
  private columnRef(node: AstNode, level: Level, role: ColumnRole | undefined): void {
    // A column outside every query level (in a CREATE INDEX, say) is not collected.
    const reference = referenceAt(node, level);
    if (role !== undefined && reference) {
      this.found.push({ reference, role });
    }
  }

  /** Records the table a RangeVar names, unless it reads a CTE. */
  private rangeVar(node: AstNode, ctes: Level['ctes']): void {
    const relname = node.string('relname');
    if (relname !== undefined && !isCteReference(node, ctes)) {
      this.tables.add(relname);
    }
  }
}
