import { isJsonObject } from '../json.ts';
import type { AstNode } from './pg-ast.ts';
import { namedExpressions } from './query-scope.ts';

/** `location`, and the bounds of a list, which say where a node is written rather than what it is. */
const LOCATION_FIELD = /location$|list_(?:start|end)$/u;

/**
 * Numbers parse trees so that two get one number exactly when they differ only in locations and in their parameters.
 * The text a number stands for names the numbers of the children, not their subtrees, so numbering a long chain of
 * operators stays linear.
 */
class Fingerprints {
  private readonly ids = new Map<string, number>();
  private readonly known = new Map<object, number>();

  of(node: AstNode): number {
    return this.tree({ [node.type]: node.fields });
  }

  private tree(tree: object): number {
    let id = this.known.get(tree);
    if (id === undefined) {
      const text = Array.isArray(tree)
        ? `[${tree.map((item) => this.part(item)).join(',')}]`
        : Object.entries(tree)
            .filter(([key]) => !LOCATION_FIELD.test(key))
            .map(([key, value]) => (key === 'ParamRef' ? key : `${key}:${this.part(value)}`))
            .join(',');
      id = this.ids.get(text) ?? this.ids.size;
      this.ids.set(text, id);
      this.known.set(tree, id);
    }
    return id;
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
  const named = items.map(namedExpressions(select.nodes('targetList')));
  // Many items can name one expression, and scanning it for each would take the product of their numbers.
  return [...new Map(named.map((node) => [node.fields, node])).values()].filter(isKey);
}

/** The nodes of the clauses of a SelectStmt that can repeat a key, without those of the queries inside them. */
function expressionsOf(select: AstNode): AstNode[] {
  const found: AstNode[] = [];
  const visit = (node: AstNode): void => {
    if (!node.is('SelectStmt')) {
      found.push(node);
      for (const child of node.children()) {
        visit(child);
      }
    }
  };
  const having = select.node('havingClause');
  for (const node of [
    ...select.nodes('targetList'),
    ...(having ? [having] : []),
    ...select.nodes('sortClause'),
    ...select.nodes('distinctClause'),
    ...select.nodes('groupClause'),
    ...select.nodes('windowClause'),
  ]) {
    visit(node);
  }
  return found;
}

/**
 * From the location of a parameter to the location of its first copy, for the parameters of the expressions a query
 * level repeats in GROUP BY, DISTINCT ON, or the ORDER BY of a DISTINCT, and of the arguments an aggregate with
 * DISTINCT repeats in its ORDER BY. Postgres compares such expressions by parameter number, so the copies need one
 * number. A parameter that is a first copy, or that has no copy, is absent.
 */
export function repeatedParameters(stmt: AstNode): ReadonlyMap<number, number> {
  const fingerprints = new Fingerprints();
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
  /** Links the parameters of each key with those of the other keys and the expressions equal to it. */
  const linkCopies = (keys: readonly AstNode[], expressions: readonly AstNode[]): void => {
    const copies = Map.groupBy(expressions, (expression) => fingerprints.of(expression));
    for (const [fingerprint, equalKeys] of Map.groupBy(keys, (key) => fingerprints.of(key))) {
      const [one, ...others] = [...equalKeys, ...(copies.get(fingerprint) ?? [])].map((node) =>
        parameterLocations(node)
      );
      for (const other of others) {
        for (const [index, location] of other.entries()) {
          link(one?.[index] ?? location, location);
        }
      }
    }
  };
  const visit = (node: AstNode): void => {
    if (node.is('SelectStmt')) {
      const keys = keysOf(node);
      if (keys.length > 0) {
        linkCopies(keys, expressionsOf(node));
      }
    } else if (node.is('FuncCall') && node.fields.agg_distinct === true) {
      // An integer or a name in the ORDER BY of an aggregate is no position or output name.
      linkCopies(sortedExpressions(node.nodes('agg_order')).filter(isKey), node.nodes('args'));
    }
    for (const child of node.children()) {
      visit(child);
    }
  };
  visit(stmt);
  return new Map([...earlier.keys()].map((location) => [location, first(location)]));
}
