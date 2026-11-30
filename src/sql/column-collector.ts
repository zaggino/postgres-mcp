import type { CatalogColumns, UnresolvedColumn } from './catalog-columns.ts';
import { addColumn } from './catalog-columns.ts';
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
    for (const name of cteNamesOf(node.node('withClause'))) {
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
interface Scope {
  readonly aliases: ReadonlyMap<string, string>;
  /** Derived-table aliases and CTE names (and aliases of CTEs) in this scope. */
  readonly derived: ReadonlySet<string>;
  readonly tables: ReadonlySet<string>;
}

/** The CTE names a WITH clause defines. */
function cteNamesOf(withClause: AstNode | undefined): string[] {
  return withClause?.nodes('ctes').flatMap((cte) => cte.string('ctename') ?? []) ?? [];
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

/** A target-list alias: the aliased expression and the depth (count of scopes) of the query level that defines it. */
interface ColumnAlias {
  readonly depth: number;
  readonly node: AstNode | undefined;
}

/** Where a walk is: the scopes of the query levels around it (innermost last) and the CTE names visible there. */
interface Level {
  readonly ctes: ReadonlySet<string>;
  readonly scopes: readonly Scope[];
}

/**
 * A node to walk: its level, where the column references in it are recorded, and whether the SelectStmts in it record
 * their used columns.
 */
interface Step {
  readonly level: Level;
  readonly node: AstNode;
  readonly sinks: readonly Found[];
  readonly used: boolean;
}

const OUTSIDE: Level = { scopes: [], ctes: new Set() };

/**
 * The fields of a SelectStmt besides its clauses: only the subqueries in them are walked. They are queued in field
 * order at their own depth, as a visitor descending the tree reaches them.
 */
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
function stepsAt(
  level: Level,
  nodes: readonly (AstNode | undefined)[],
  sinks: readonly Found[],
  used: boolean
): Step[] {
  return nodes.flatMap((node) => (node ? [{ node, level, sinks, used }] : []));
}

/**
 * One recursive walk over a statement. Each SelectStmt is walked once, with the scopes of the levels around it; its
 * WHERE, JOIN, HAVING and ORDER BY count as conditions (all but ORDER BY also as filters), and its select list, other
 * FROM content, GROUP BY, DISTINCT and WINDOW as used only. A column a filter compares for equality
 * (`comparesForEquality`) is also an equality. Each clause is walked breadth-first; the order matters only for
 * target-list aliases, which are kept by name for the whole statement, the latest one winning.
 */
class ColumnWalk {
  readonly used: Found = { columns: new Map(), unresolved: [] };
  readonly conditions: Found = { columns: new Map(), unresolved: [] };
  readonly filters: Found = { columns: new Map(), unresolved: [] };
  readonly equalities: Found = { columns: new Map(), unresolved: [] };
  private readonly aliases = new Map<string, ColumnAlias>();
  /** The aliases being expanded, so an alias whose expression names itself is not expanded again. */
  private readonly expanding = new Set<ColumnAlias>();

  /** Walks a statement; one that is no SelectStmt contributes the SelectStmts inside it. */
  statement(stmt: AstNode): void {
    this.walk([{ node: stmt, level: OUTSIDE, sinks: [], used: true }]);
  }

  /**
   * Walks `steps` breadth-first, walking each SelectStmt reached as a query level inside the step's level. The fields of
   * a SelectStmt that hold only further SelectStmts join the queue, so they are reached in breadth-first order too.
   */
  private walk(steps: readonly Step[]): void {
    const queue = [...steps];
    // for-of over an array also visits elements appended during iteration.
    for (const step of queue) {
      const { node, sinks } = step;
      if (node.is('SelectStmt')) {
        // One push per step: a VALUES list can have more rows than a spread call takes arguments.
        for (const next of this.select(node, step.level, step.used)) {
          queue.push(next);
        }
      } else if (node.is('ColumnRef')) {
        this.columnRef(node, step.level, sinks);
      } else if (node.is('JoinExpr')) {
        // The ON condition of a join is a condition and a filter; the joined items are not.
        queue.push(
          ...stepsAt(step.level, [node.node('larg'), node.node('rarg')], sinks, step.used),
          ...stepsAt(step.level, [node.node('quals')], [...sinks, this.conditions, this.filters], step.used)
        );
      } else if (sinks.includes(this.filters) && comparesForEquality(node)) {
        // Only a column that is itself an operand is compared for equality, not one inside an operand's expression.
        for (const child of node.children()) {
          queue.push({ ...step, node: child, sinks: child.is('ColumnRef') ? [...sinks, this.equalities] : sinks });
        }
      } else if (node.is('WithClause')) {
        // A CTE body sees the levels around the WITH; in a non-recursive WITH, only the CTEs defined before it.
        const ctes = node.nodes('ctes');
        const names = cteNamesOf(node);
        const recursive = node.fields.recursive === true;
        for (const [index, cte] of ctes.entries()) {
          const visible = new Set([...step.level.ctes, ...(recursive ? names : names.slice(0, index))]);
          queue.push({ ...step, node: cte, level: { ...step.level, ctes: visible } });
        }
      } else {
        for (const child of node.children()) {
          queue.push({ ...step, node: child });
        }
      }
    }
  }

  /** Walks the clauses of a SelectStmt and returns the steps of its other fields, which only subqueries can be in. */
  private select(select: AstNode, outer: Level, used: boolean): Step[] {
    const own = cteNamesOf(select.node('withClause'));
    const ctes = own.length === 0 ? outer.ctes : new Set([...outer.ctes, ...own]);
    const level: Level = { scopes: [...outer.scopes, scopeOf(select.nodes('fromClause'), ctes)], ctes };
    const depth = level.scopes.length;
    const plain = used ? [this.used] : [];
    const condition = [...plain, this.conditions];
    const filter = [...condition, this.filters];
    const steps = (nodes: readonly (AstNode | undefined)[], sinks: readonly Found[]): Step[] =>
      stepsAt(level, nodes, sinks, used);

    for (const target of select.nodes('targetList')) {
      const name = target.string('name');
      if (name) {
        this.aliases.set(name, { node: target.node('val'), depth });
      }
    }

    for (const target of select.nodes('targetList')) {
      this.walk(steps([target.node('val')], plain));
    }
    this.walk(steps([select.node('whereClause')], filter));
    for (const item of select.nodes('fromClause')) {
      this.walk(steps([item], plain));
    }
    for (const clause of ['groupClause', 'distinctClause', 'windowClause']) {
      this.walk(steps(select.nodes(clause), plain));
    }
    this.walk(steps([select.node('havingClause')], filter));
    for (const sortItem of select.nodes('sortClause')) {
      const node = sortItem.node('node');
      const alias = node?.is('ColumnRef') ? this.aliasNamed(node) : undefined;
      if (alias?.depth === depth) {
        this.expandAlias(alias, steps([alias.node], condition));
      } else {
        this.walk(steps([node], condition));
      }
    }

    // The other fields sit beside this level: set-operation arms, VALUES and LIMIT see its CTEs, and the WITH clause
    // sees the CTEs around it (the walk adds its own per CTE body).
    const beside: Level = { scopes: outer.scopes, ctes };
    // `operand` gives one node, a list of nodes or nothing; the steps want a list.
    return Object.keys(select.fields)
      .filter((field) => NESTED_ONLY_FIELDS.has(field))
      .flatMap((field) =>
        stepsAt(field === 'withClause' ? outer : beside, [select.operand(field) ?? []].flat(), [], used)
      );
  }

  /**
   * A column reference. A single name that is a target-list alias is no column: in a condition of the level that
   * defines it, its expression counts as a condition (and a filter, in one) instead.
   */
  private columnRef(node: AstNode, level: Level, sinks: readonly Found[]): void {
    // A column outside every SelectStmt (in an UPDATE, say) is not collected.
    const scope = level.scopes.at(-1);
    const fields = node.nodes('fields').map((field) => (field.is('String') ? (field.string('sval') ?? '') : '*'));
    const [first, second] = fields;
    if (!scope || first === undefined || first === '*') {
      return;
    }
    if (fields.length === 1) {
      const alias = this.aliases.get(first);
      if (alias) {
        if (sinks.includes(this.conditions) && alias.depth === level.scopes.length) {
          // The expression an alias names is no operand of the comparison around the alias.
          const conditionSinks = sinks.filter((found) => found !== this.used && found !== this.equalities);
          this.expandAlias(alias, stepsAt(level, [alias.node], conditionSinks, false));
        }
        return;
      }
      const tables = [...scope.tables];
      for (const found of sinks) {
        found.unresolved.push({ column: first, tables });
      }
    } else if (fields.length === 2 && second !== undefined && second !== '*') {
      // Qualified column (e.g., u.name), possibly of an enclosing query (a correlated reference).
      const table = tableForQualifier(level.scopes, first);
      if (table !== undefined) {
        for (const found of sinks) {
          addColumn(found.columns, table, second);
        }
      }
    }
  }

  private expandAlias(alias: ColumnAlias, steps: readonly Step[]): void {
    if (this.expanding.has(alias)) {
      return;
    }
    this.expanding.add(alias);
    this.walk(steps);
    this.expanding.delete(alias);
  }

  /** The target-list alias a ColumnRef names, when it is a single name that is one. */
  private aliasNamed(ref: AstNode): ColumnAlias | undefined {
    const fields = ref.strings('fields');
    const [name] = fields;
    return fields.length === 1 && name !== undefined ? this.aliases.get(name) : undefined;
  }
}
