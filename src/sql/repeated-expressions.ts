import type { JsonObject } from '../json.ts';
import { isJsonObject } from '../json.ts';
import type { CandidateScope, CatalogColumns, ColumnReference } from './catalog-columns.ts';
import { visitNodes } from './column-collector.ts';
import { builtInName } from './expressions.ts';
import { AstNode } from './pg-ast.ts';
import type { Place } from './query-scope.ts';
import { namedExpressions, placesAt } from './query-scope.ts';

/** `location`, and the bounds of a list, which say where a node is written rather than what it is. */
const LOCATION_FIELD = /location$|list_(?:start|end)$/u;

/** A column as it is compared: the level it reads, its FROM item there, and its name. */
interface Column {
  readonly depth: number;
  readonly item: number | undefined;
  readonly name: string;
}

/** By the `fields` of a node: the column a ColumnRef reads, and the number of query levels a node is written in. */
interface Placed {
  readonly columns: ReadonlyMap<object, Column>;
  readonly depths: ReadonlyMap<object, number>;
}

/**
 * The place each ColumnRef reads, of those `placesAt` gives: the innermost whose level has a table with the column, as
 * the catalog says. It is the innermost of all when the catalog cannot say: a level that may get the column from
 * something else, or has a table the catalog does not know, hides the levels around it.
 */
async function readPlaces(
  columns: readonly (readonly Place[])[],
  catalog: CatalogColumns
): Promise<readonly (Place | undefined)[]> {
  /** By innermost level, then by column name: one reference for each place. */
  const asked = new Map<CandidateScope, Map<string, readonly ColumnReference[]>>();
  const references = columns.map((places) => {
    const [first] = places;
    if (!first || places.length === 1) {
      return [];
    }
    const byName = asked.get(first.tables) ?? new Map<string, readonly ColumnReference[]>();
    asked.set(first.tables, byName);
    const found = byName.get(first.name) ?? places.map(({ name, tables }) => ({ column: name, scopes: [tables] }));
    byName.set(first.name, found);
    return found;
  });
  const all = [...asked.values()].flatMap((byName) => [...byName.values()].flat());
  const owners = await catalog.resolve(all);
  const known = await catalog.tables(
    all.flatMap((reference) => ('scopes' in reference ? reference.scopes : [])).flatMap(({ tables }) => tables)
  );
  return columns.map((places, column) => {
    // Nothing was asked about a column that only one level can have.
    for (const [index, reference] of (references[column] ?? []).entries()) {
      const place = places[index];
      if (!place || (owners.get(reference)?.length ?? 0) > 0) {
        return place;
      }
      if (place.tables.opaque || !place.tables.tables.every((table) => known.has(table))) {
        break;
      }
    }
    return places[0];
  });
}

/**
 * Places the columns of `stmt`. A column without a qualifier in a FROM of several items has the alias of the join that
 * covers them all, else the item the qualifiers written before that name at that level agree on, or none. A star, and a
 * column that no FROM of the statement places, are absent.
 */
async function placeNodes(stmt: AstNode, catalog: CatalogColumns): Promise<Placed> {
  const fields: JsonObject[] = [];
  const candidates: (readonly Place[])[] = [];
  const depths = new Map<object, number>();
  visitNodes(stmt, (node, level) => {
    depths.set(node.fields, level.scopes.length);
    if (node.is('ColumnRef')) {
      fields.push(node.fields);
      candidates.push(placesAt(node, level));
    }
  });
  const places = await readPlaces(candidates, catalog);
  /** By level, then by column name: the positions of the FROM items that have the column. */
  const items = new Map<object, Map<string, Set<number>>>();
  for (const place of places) {
    if (place?.item !== undefined) {
      const byName = items.get(place.level) ?? new Map<string, Set<number>>();
      items.set(place.level, byName);
      byName.set(place.name, (byName.get(place.name) ?? new Set()).add(place.item));
    }
  }
  const columns = new Map<object, Column>();
  for (const [index, ref] of fields.entries()) {
    const place = places[index];
    if (place) {
      const { depth, level, item, name } = place;
      const [only, ...others] = items.get(level)?.get(name) ?? [];
      columns.set(ref, { depth, item: item ?? (others.length === 0 ? only : undefined), name });
    }
  }
  return { columns, depths };
}

/**
 * Numbers parse trees so that two get one number when they differ only in locations, in their parameters, in a
 * `pg_catalog` before a function or type name, and in how they spell a column that `placeNodes` reads as one. A tree
 * that holds a subquery numbers the levels opened inside it from the tree, so that a copy written in a deeper level
 * gets the same number. The text a number stands for names the numbers of the children, not their subtrees, so
 * numbering a long chain of operators stays linear.
 */
class Fingerprints {
  private readonly ids = new Map<string, number>();
  /** The numbers of trees that hold no subquery. */
  private readonly known = new Map<object, number>();
  /** By the number of levels around a tree that holds a subquery: the numbers of it and of the trees under it. */
  private readonly knownFrom = new Map<number, Map<object, number>>();
  private readonly selects = new Map<object, number>();
  private readonly placed: Placed;

  constructor(placed: Placed) {
    this.placed = placed;
  }

  of(node: AstNode): number {
    const base = this.subqueries(node.fields) > 0 ? this.placed.depths.get(node.fields) : undefined;
    return this.tree({ [node.type]: node.fields }, base);
  }

  /** The number of SelectStmts under `tree`, which the copies of an expression share. */
  subqueries(tree: object): number {
    let count = this.selects.get(tree);
    if (count === undefined) {
      count = 0;
      for (const [key, value] of Object.entries(tree)) {
        if (Array.isArray(value) || isJsonObject(value)) {
          count += this.subqueries(value) + (key === 'SelectStmt' ? 1 : 0);
        }
      }
      this.selects.set(tree, count);
    }
    return count;
  }

  private tree(tree: object, base: number | undefined): number {
    const known = base === undefined ? this.known : this.knownAt(base);
    let id = known.get(tree);
    if (id === undefined) {
      const column = this.placed.columns.get(tree);
      const text = column ? columnText(column, base) : this.textOf(tree, base);
      id = this.ids.get(text) ?? this.ids.size;
      this.ids.set(text, id);
      known.set(tree, id);
    }
    return id;
  }

  private knownAt(base: number): Map<object, number> {
    const known = this.knownFrom.get(base) ?? new Map<object, number>();
    this.knownFrom.set(base, known);
    return known;
  }

  /** Loops, because the callbacks of `map` would add stack frames at every level of a deep tree. */
  private textOf(tree: object, base: number | undefined): string {
    const parts: string[] = [];
    if (Array.isArray(tree)) {
      for (const item of tree) {
        parts.push(this.part(item, base));
      }
      return `[${parts.join(',')}]`;
    }
    for (const [key, value] of Object.entries(tree)) {
      if (key === 'ParamRef') {
        parts.push(key);
      } else if (key === 'funcname' || key === 'names') {
        const owner = AstNode.from({ [key === 'names' ? 'TypeName' : 'FuncCall']: tree });
        parts.push(`${key}:${this.part((owner && builtInName(owner, key)) ?? value, base)}`);
      } else if (!LOCATION_FIELD.test(key)) {
        parts.push(`${key}:${this.part(value, base)}`);
      }
    }
    return parts.join(',');
  }

  private part(value: unknown, base: number | undefined): string {
    return Array.isArray(value) || isJsonObject(value) ? `#${this.tree(value, base)}` : JSON.stringify(value);
  }
}

/** `base` is the number of levels around the numbered tree; a level from there on is one opened inside it. */
function columnText({ depth, item, name }: Column, base: number | undefined): string {
  const inside = base !== undefined && depth >= base;
  return `column ${JSON.stringify([inside, inside ? depth - base : depth, item, name])}`;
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

/** Adds the locations of the parameters under `node` to `found`, in the order of its fields. */
function parameterLocations(node: AstNode, found: number[] = []): number[] {
  if (node.is('ParamRef')) {
    found.push(node.number('location') ?? 0);
  } else {
    for (const child of node.children()) {
      parameterLocations(child, found);
    }
  }
  return found;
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
  return !isParameter(node) && parameterLocations(node).length > 0;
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

/** Keys by the number of subqueries each holds, then by fingerprint, to the locations of their parameters. */
type Keys = Map<number, Map<number, readonly number[]>>;

/**
 * From the location of a parameter to the location of its first copy, for the parameters of the expressions a query
 * level repeats in GROUP BY, DISTINCT ON, or the ORDER BY of a DISTINCT, subqueries included, and of the arguments an
 * aggregate with DISTINCT repeats in its ORDER BY. Postgres compares such expressions by parameter number, so the
 * copies need one number. A parameter that is a first copy, or that has no copy, is absent.
 */
export async function repeatedParameters(stmt: AstNode, catalog: CatalogColumns): Promise<ReadonlyMap<number, number>> {
  const fingerprints = new Fingerprints(await placeNodes(stmt, catalog));
  const links = new Links();
  /** Links the parameters of `node`, one by one, with those of the key it repeats; false when it repeats none. */
  const linkRepeat = (keys: Keys, node: AstNode): boolean => {
    // Numbering a tree that holds subqueries reads all of it again for its depth, so only a possible copy is numbered.
    const locations = keys.get(fingerprints.subqueries(node.fields))?.get(fingerprints.of(node));
    if (!locations) {
      return false;
    }
    for (const [index, location] of parameterLocations(node).entries()) {
      links.add(locations[index] ?? location, location);
    }
    return true;
  };
  /** Adds `keys` to `found`, linking each one that equals a key already there. */
  const addKeys = (found: Keys, keys: readonly AstNode[]): void => {
    for (const key of keys) {
      if (!linkRepeat(found, key)) {
        const count = fingerprints.subqueries(key.fields);
        const same = found.get(count) ?? new Map<number, readonly number[]>();
        found.set(count, same.set(fingerprints.of(key), parameterLocations(key)));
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
        const found: Keys = new Map([...repeatable].map(([count, same]) => [count, new Map(same)]));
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
  return links.firstCopies();
}
