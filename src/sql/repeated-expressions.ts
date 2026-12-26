import type { JsonObject } from '../json.ts';
import { isJsonObject } from '../json.ts';
import type { CatalogColumns } from './catalog-columns.ts';
import type { Column, Placed } from './column-placement.ts';
import { placeNodes } from './column-placement.ts';
import { builtInNameOf } from './expressions.ts';
import { AstNode } from './pg-ast.ts';
import { namedExpressions } from './query-scope.ts';

/** `location`, and the bounds of a list, which say where a node is written rather than what it is. */
const LOCATION_FIELD = /location$|list_(?:start|end)$/u;

/**
 * Numbers parse trees so that two get one number when they differ only in locations, in their parameters, in a
 * `pg_catalog` before a function or type name, and in what is written before the name of a placed column. The text a
 * number stands for names the numbers of the children, not their subtrees, so numbering a long chain of operators stays
 * linear.
 */
class Shapes {
  private readonly ids = new Map<string, number>();
  private readonly known = new Map<object, number>();
  private readonly columns: Placed['columns'];

  constructor(columns: Placed['columns']) {
    this.columns = columns;
  }

  of(node: AstNode): number {
    return this.tree({ [node.type]: node.fields });
  }

  private tree(tree: object): number {
    let id = this.known.get(tree);
    if (id === undefined) {
      const column = this.columns.get(tree);
      const text = column ? `column ${JSON.stringify(column.name)}` : this.textOf(tree);
      id = this.ids.get(text) ?? this.ids.size;
      this.ids.set(text, id);
      this.known.set(tree, id);
    }
    return id;
  }

  /** Loops, because the callbacks of `map` would add stack frames at every level of a deep tree. */
  private textOf(tree: object): string {
    const parts: string[] = [];
    if (Array.isArray(tree)) {
      for (const item of tree) {
        parts.push(this.part(item));
      }
      return `[${parts.join(',')}]`;
    }
    for (const [key, value] of Object.entries(tree)) {
      if (key === 'ParamRef') {
        parts.push(key);
      } else if ((key === 'funcname' || key === 'names') && Array.isArray(value)) {
        const names = value.flatMap((item) => AstNode.from(item)?.string('sval') ?? []);
        parts.push(`${key}:${this.part(builtInNameOf(names) ?? value)}`);
      } else if (!LOCATION_FIELD.test(key)) {
        parts.push(`${key}:${this.part(value)}`);
      }
    }
    return parts.join(',');
  }

  private part(value: unknown): string {
    return Array.isArray(value) || isJsonObject(value) ? `#${this.tree(value)}` : JSON.stringify(value);
  }
}

/** The placed columns and the parameter locations under a node, each in the order of its fields. */
interface Leaves {
  readonly columns: Column[];
  readonly locations: number[];
}

function noLeaves(): Leaves {
  return { columns: [], locations: [] };
}

function leavesOf(node: AstNode, placed: Placed['columns'], found = noLeaves()): Leaves {
  const column = placed.get(node.fields);
  if (column) {
    found.columns.push(column);
  } else if (node.is('ParamRef')) {
    found.locations.push(node.number('location') ?? 0);
  } else {
    for (const child of node.children()) {
      leavesOf(child, placed, found);
    }
  }
  return found;
}

/**
 * What tells apart the columns of two expressions of one shape. A level opened inside the expression counts from it, so
 * that a copy written in a deeper level matches.
 */
function columnsKey({ columns }: Leaves, levels: number | undefined): string {
  return JSON.stringify(
    columns.map(({ depth, item, name }) => {
      const inside = levels !== undefined && depth >= levels;
      return [inside, inside ? depth - levels : depth, item, name];
    })
  );
}

/** Groups of locations: linking two joins their groups. */
class Links {
  /** From a location to an earlier one of its group; the first of a group is absent. */
  private readonly earlier = new Map<number, number>();

  add(one: number, other: number): void {
    const roots = [this.first(one), this.first(other)] as const;
    if (roots[0] !== roots[1]) {
      this.earlier.set(Math.max(...roots), Math.min(...roots));
    }
  }

  /** From each location that is not the first of its group to the first. */
  firstCopies(): ReadonlyMap<number, number> {
    return new Map([...this.earlier.keys()].map((location) => [location, this.first(location)]));
  }

  private first(location: number): number {
    const before = this.earlier.get(location);
    if (before === undefined) {
      return location;
    }
    const found = this.first(before);
    this.earlier.set(location, found);
    return found;
  }
}

function isParameter(node: AstNode | undefined): boolean {
  return node?.is('TypeCast') ? isParameter(node.node('arg')) : node?.is('ParamRef') === true;
}

/** The expressions GROUP BY groups by: Postgres takes `(a, b)` as two of them, and `ROW(a, b)` as one. */
function groupingItems(items: readonly AstNode[]): AstNode[] {
  return items.flatMap((item) => {
    if (item.is('GroupingSet')) {
      return groupingItems(item.nodes('content'));
    }
    const isList = item.is('RowExpr') && item.string('row_format') === 'COERCE_IMPLICIT_CAST';
    return isList ? groupingItems(item.nodes('args')) : [item];
  });
}

/** A parameter on its own takes its type from no expression, and it would equal every other parameter. */
function isKey(node: AstNode): boolean {
  return !isParameter(node) && leavesOf(node, new Map()).locations.length > 0;
}

function sortedExpressions(sorts: readonly AstNode[]): AstNode[] {
  return sorts.flatMap((sort) => sort.node('node') ?? []);
}

/** The expressions of a SelectStmt that Postgres matches against its other expressions, each once. */
function keysOf(select: AstNode): AstNode[] {
  const sorted = select.fields.distinctClause === undefined ? [] : select.nodes('sortClause');
  const items = [
    ...groupingItems(select.nodes('groupClause')),
    ...select.nodes('distinctClause'),
    ...sortedExpressions(sorted),
  ];
  // GROUP BY prefers an input column to an output column of that name. Reading the output column first there only links
  // more expressions that are equal anyway.
  return namedExpressions(select.nodes('targetList'), items).filter(isKey);
}

/** The clauses of a SelectStmt that can repeat a key, the queries inside them included. */
function clausesOf(select: AstNode): AstNode[] {
  const having = select.node('havingClause');
  return [
    ...select.nodes('targetList'),
    ...(having ? [having] : []),
    ...select.nodes('sortClause'),
    ...select.nodes('distinctClause'),
    ...select.nodes('groupClause'),
    ...select.nodes('windowClause'),
  ];
}

/** Keys by shape, then by columns, to the locations of their parameters. */
type Keys = Map<number, Map<string, readonly number[]>>;

/** From the location of a parameter to the location of its first copy. A first copy, or one without a copy, is absent. */
export interface RepeatedParameters {
  /** The copies whose columns are placed alike. */
  readonly sure: ReadonlyMap<number, number>;
  /** Every expression of a key's shape, whatever its columns are. Includes `sure`. */
  readonly possible: ReadonlyMap<number, number>;
}

/**
 * The parameters of the expressions a query level repeats in GROUP BY, DISTINCT ON, or the ORDER BY of a DISTINCT,
 * subqueries included, and of the arguments an aggregate with DISTINCT repeats in its ORDER BY. Postgres compares such
 * expressions by parameter number, so the copies need one number.
 */
export async function repeatedParameters(stmt: AstNode, catalog: CatalogColumns): Promise<RepeatedParameters> {
  const { columns, depths } = await placeNodes(stmt, catalog);
  const shapes = new Shapes(columns);
  const sure = new Links();
  const possible = new Links();
  /** Links the parameters of `node`, one by one, with those of the key it repeats; false when it surely repeats none. */
  const linkRepeat = (keys: Keys, node: AstNode): boolean => {
    const sameShape = keys.get(shapes.of(node));
    if (!sameShape) {
      return false;
    }
    const leaves = leavesOf(node, columns);
    const link = (links: Links, locations: readonly number[]): void => {
      for (const [index, location] of leaves.locations.entries()) {
        links.add(locations[index] ?? location, location);
      }
    };
    // The first key of the shape only, so that the work stays linear in the number of expressions.
    const [first = []] = sameShape.values();
    link(possible, first);
    const locations = sameShape.get(columnsKey(leaves, depths.get(node.fields)));
    if (!locations) {
      return false;
    }
    link(sure, locations);
    return true;
  };
  /** Adds `keys` to `found`, linking each one that equals a key already there. */
  const addKeys = (found: Keys, keys: readonly AstNode[]): void => {
    for (const key of keys) {
      if (!linkRepeat(found, key)) {
        const shape = shapes.of(key);
        const leaves = leavesOf(key, columns);
        const sameShape = found.get(shape) ?? new Map<string, readonly number[]>();
        found.set(shape, sameShape.set(columnsKey(leaves, depths.get(key.fields)), leaves.locations));
      }
    }
  };
  /** Links `node` and the nodes under it with the keys they repeat. `repeatable` holds those of the levels around. */
  const visit = (node: AstNode, repeatable: Keys): void => {
    if (repeatable.size > 0) {
      linkRepeat(repeatable, node);
    }
    let inClauses = repeatable;
    const clauses = new Set<JsonObject>();
    if (node.is('SelectStmt')) {
      const keys = keysOf(node);
      if (keys.length > 0) {
        const found: Keys = new Map([...repeatable].map(([shape, same]) => [shape, new Map(same)]));
        addKeys(found, keys);
        inClauses = found;
        for (const clause of clausesOf(node)) {
          clauses.add(clause.fields);
        }
      }
    } else if (node.is('FuncCall') && node.fields.agg_distinct === true) {
      // An integer or a name in the ORDER BY of an aggregate is no position or output name.
      const found: Keys = new Map();
      addKeys(found, sortedExpressions(node.nodes('agg_order')).filter(isKey));
      for (const arg of node.nodes('args')) {
        linkRepeat(found, arg);
      }
    }
    for (const child of node.children()) {
      visit(child, clauses.has(child.fields) ? inClauses : repeatable);
    }
  };
  visit(stmt, new Map());
  return { sure: sure.firstCopies(), possible: possible.firstCopies() };
}
