import type { JsonObject } from '../json.ts';
import { isJsonObject } from '../json.ts';
import { visitNodes } from './column-collector.ts';
import { builtInName } from './expressions.ts';
import type { AstNode } from './pg-ast.ts';
import type { Place } from './query-scope.ts';
import { namedExpressions, placeAt } from './query-scope.ts';

/** `location`, and the bounds of a list, which say where a node is written rather than what it is. */
const LOCATION_FIELD = /location$|list_(?:start|end)$/u;

/**
 * The text to compare a node by where Postgres takes two spellings as the same, keyed by the node's JSON. A ColumnRef
 * (its `fields`) has the depth of the level it reads and its name, with its FROM item only where the level reads that
 * name of two different ones. The `funcname` of a function has the name without `pg_catalog`. A star, a column that no
 * FROM of the statement places, and a function of another schema are absent.
 */
function spellings(stmt: AstNode): ReadonlyMap<object, string> {
  const texts = new Map<object, string>();
  const columns: { readonly fields: JsonObject; readonly place: Place }[] = [];
  /** By level, then by column name: the FROM items its qualifiers name, in the order found. */
  const sources = new Map<object, Map<string, object[]>>();
  visitNodes(stmt, {
    claim: (node, level) => {
      const place = node.is('ColumnRef') ? placeAt(node, level) : undefined;
      if (place) {
        columns.push({ fields: node.fields, place });
        const byName = sources.get(place.level) ?? new Map<string, object[]>();
        sources.set(place.level, byName);
        const named = byName.get(place.name) ?? [];
        byName.set(place.name, named);
        if (place.source && !named.includes(place.source)) {
          named.push(place.source);
        }
      }
      const name = node.is('FuncCall') ? builtInName(node) : undefined;
      if (name !== undefined && typeof node.fields.funcname === 'object' && node.fields.funcname !== null) {
        texts.set(node.fields.funcname, `function ${JSON.stringify(name)}`);
      }
    },
  });
  for (const { fields, place } of columns) {
    const named = sources.get(place.level)?.get(place.name) ?? [];
    const source = named.length > 1 && place.source ? [named.indexOf(place.source)] : [];
    texts.set(fields, `column ${JSON.stringify([place.depth, ...source, place.name])}`);
  }
  return texts;
}

/**
 * Numbers parse trees so that two get one number when they differ only in locations, in their parameters, and in what
 * `spellings` reads as the same. The text a number stands for names the numbers of the children, not their subtrees, so
 * numbering a long chain of operators stays linear.
 */
class Fingerprints {
  private readonly ids = new Map<string, number>();
  private readonly known = new Map<object, number>();
  private readonly texts: ReadonlyMap<object, string>;

  constructor(texts: ReadonlyMap<object, string>) {
    this.texts = texts;
  }

  of(node: AstNode): number {
    return this.tree({ [node.type]: node.fields });
  }

  private tree(tree: object): number {
    let id = this.known.get(tree);
    if (id === undefined) {
      const text = this.texts.get(tree) ?? this.textOf(tree);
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

/**
 * From the location of a parameter to the location of its first copy, for the parameters of the expressions a query
 * level repeats in GROUP BY, DISTINCT ON, or the ORDER BY of a DISTINCT, subqueries included, and of the arguments an
 * aggregate with DISTINCT repeats in its ORDER BY. Postgres compares such expressions by parameter number, so the
 * copies need one number. A parameter that is a first copy, or that has no copy, is absent.
 */
export function repeatedParameters(stmt: AstNode): ReadonlyMap<number, number> {
  const fingerprints = new Fingerprints(spellings(stmt));
  const earlier = new Map<number, number>();
  const first = (location: number): number => {
    const before = earlier.get(location);
    if (before === undefined) {
      return location;
    }
    const found = first(before);
    earlier.set(location, found);
    return found;
  };
  const link = (one: number, other: number): void => {
    const roots = [first(one), first(other)] as const;
    if (roots[0] !== roots[1]) {
      earlier.set(Math.max(...roots), Math.min(...roots));
    }
  };
  /** Links the parameters of `node`, one by one, with those of the key it repeats; false when it repeats none. */
  const linkRepeat = (keys: ReadonlyMap<number, readonly number[]>, node: AstNode): boolean => {
    const locations = keys.get(fingerprints.of(node));
    if (!locations) {
      return false;
    }
    for (const [index, location] of parameterLocations(node).entries()) {
      link(locations[index] ?? location, location);
    }
    return true;
  };
  /** Adds `keys` to `found`, by fingerprint, linking each one that equals a key already there. */
  const addKeys = (found: Map<number, readonly number[]>, keys: readonly AstNode[]): void => {
    for (const key of keys) {
      if (!linkRepeat(found, key)) {
        found.set(fingerprints.of(key), parameterLocations(key));
      }
    }
  };
  /** Links `node` and the nodes under it with the keys they repeat. `repeatable` holds those of the levels around. */
  const visit = (node: AstNode, repeatable: ReadonlyMap<number, readonly number[]>): void => {
    if (repeatable.size > 0) {
      linkRepeat(repeatable, node);
    }
    let inClauses = repeatable;
    const clauses = new Set<JsonObject>();
    if (node.is('SelectStmt')) {
      const keys = keysOf(node);
      if (keys.length > 0) {
        const found = new Map(repeatable);
        addKeys(found, keys);
        inClauses = found;
        for (const clause of clausesOf(node)) {
          clauses.add(clause.fields);
        }
      }
    } else if (node.is('FuncCall') && node.fields.agg_distinct === true) {
      // An integer or a name in the ORDER BY of an aggregate is no position or output name.
      const found = new Map<number, readonly number[]>();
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
  return new Map([...earlier.keys()].map((location) => [location, first(location)]));
}
