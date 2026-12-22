import { isJsonObject } from '../json.ts';
import type { AstNode } from './pg-ast.ts';
import { namedExpression } from './query-scope.ts';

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

/** Adds the locations of the parameters of a parse tree to `found`, in the order of its fields. */
function parameterLocations(tree: unknown, found: number[]): number[] {
  if (Array.isArray(tree)) {
    for (const item of tree) {
      parameterLocations(item, found);
    }
  } else if (isJsonObject(tree)) {
    for (const [key, value] of Object.entries(tree)) {
      if (key === 'ParamRef' && isJsonObject(value)) {
        found.push(Number(value.location));
      } else {
        parameterLocations(value, found);
      }
    }
  }
  return found;
}

function holdsParameter(node: AstNode): boolean {
  return node.is('ParamRef') || node.children().some(holdsParameter);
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
  return !isParameter(node) && holdsParameter(node);
}

/** The expressions of a SelectStmt that Postgres matches against its other expressions. */
function keysOf(select: AstNode): AstNode[] {
  const targets = select.nodes('targetList');
  const sorted = select.fields.distinctClause === undefined ? [] : select.nodes('sortClause');
  const items = [
    ...groupingItems(select.nodes('groupClause')),
    ...select.nodes('distinctClause'),
    ...sorted.flatMap((sort) => sort.node('node') ?? []),
  ];
  return items.map((item) => namedExpression(targets, item)).filter(isKey);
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
 * number. The first copy maps to itself, and a parameter with no copy is absent.
 */
export function repeatedParameters(stmt: AstNode): ReadonlyMap<number, number> {
  const fingerprints = new Fingerprints();
  const earlier = new Map<number, number>();
  const first = (location: number): number => {
    const before = earlier.get(location);
    if (before === undefined || before === location) {
      return location;
    }
    const found = first(before);
    earlier.set(location, found);
    return found;
  };
  const link = (one: number, other: number): void => {
    const [low, high] = [first(one), first(other)].toSorted((a, b) => a - b);
    if (one !== other && low !== undefined && high !== undefined) {
      earlier.set(low, low);
      earlier.set(high, low);
    }
  };
  /** Links the parameters of each key with those of the other keys and the expressions equal to it. */
  const linkCopies = (keys: readonly AstNode[], expressions: readonly AstNode[]): void => {
    const copies = Map.groupBy(expressions, (expression) => fingerprints.of(expression));
    for (const [fingerprint, equalKeys] of Map.groupBy(keys, (key) => fingerprints.of(key))) {
      const [one, ...others] = [...equalKeys, ...(copies.get(fingerprint) ?? [])].map((node) =>
        parameterLocations(node.fields, [])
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
      const sorted = node.nodes('agg_order').flatMap((sort) => sort.node('node') ?? []);
      linkCopies(sorted.filter(isKey), node.nodes('args'));
    }
    for (const child of node.children()) {
      visit(child);
    }
  };
  visit(stmt);
  return new Map([...earlier.keys()].map((location) => [location, first(location)]));
}
