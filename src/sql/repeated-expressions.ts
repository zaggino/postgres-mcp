import { isJsonObject } from '../json.ts';
import { position, singleName } from './column-collector.ts';
import type { AstNode } from './pg-ast.ts';
import { targetAt } from './query-scope.ts';

/** `location`, and the bounds of a list, which say where a node is written rather than what it is. */
const LOCATION_FIELD = /location$|list_(?:start|end)$/u;

/** The locations of two parameters at the same place in two equal trees. */
type Pair = readonly [number, number];

function comparedFields(tree: Readonly<Record<string, unknown>>): string[] {
  return Object.keys(tree).filter((key) => !LOCATION_FIELD.test(key));
}

/** Whether two parse trees differ only in locations and parameter numbers; adds their parameters to `pairs`. */
function sameTree(first: unknown, second: unknown, pairs: Pair[]): boolean {
  if (Array.isArray(first)) {
    return (
      Array.isArray(second) &&
      first.length === second.length &&
      first.every((item, index) => sameTree(item, second[index], pairs))
    );
  }
  if (!isJsonObject(first) || !isJsonObject(second)) {
    return first === second;
  }
  const keys = comparedFields(first);
  return (
    keys.length === comparedFields(second).length &&
    keys.every((key) => {
      if (key !== 'ParamRef') {
        return sameTree(first[key], second[key], pairs);
      }
      const one = first[key];
      const other = second[key];
      if (!isJsonObject(one) || !isJsonObject(other)) {
        return false;
      }
      pairs.push([Number(one.location), Number(other.location)]);
      return true;
    })
  );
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

/** The expressions of a SelectStmt that Postgres matches against its other expressions. */
function keysOf(select: AstNode): AstNode[] {
  const targets = select.nodes('targetList');
  const sorted = select.fields.distinctClause === undefined ? [] : select.nodes('sortClause');
  const items = [
    ...groupingItems(select.nodes('groupClause')),
    ...select.nodes('distinctClause'),
    ...sorted.flatMap((sort) => sort.node('node') ?? []),
  ];
  return items.flatMap((item) => {
    const name = singleName(item);
    const named = name === undefined ? undefined : targets.find((target) => target.string('name') === name);
    const key = named?.node('val') ?? targetAt(targets, position(item)) ?? item;
    // A parameter on its own takes its type from no expression, and it would equal every other parameter.
    return !isParameter(key) && holdsParameter(key) ? [key] : [];
  });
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
 * level repeats in GROUP BY, DISTINCT ON, or the ORDER BY of a DISTINCT. Postgres compares such expressions by
 * parameter number, so the copies need one number. The first copy maps to itself, and a parameter with no copy is
 * absent.
 */
export function repeatedParameters(stmt: AstNode): ReadonlyMap<number, number> {
  const earlier = new Map<number, number>();
  const first = (location: number): number => {
    const before = earlier.get(location);
    return before === undefined || before === location ? location : first(before);
  };
  const link = ([one, other]: Pair): void => {
    const [low, high] = [first(one), first(other)].toSorted((a, b) => a - b);
    if (one !== other && low !== undefined && high !== undefined) {
      earlier.set(low, low);
      earlier.set(high, low);
    }
  };
  const visit = (node: AstNode): void => {
    if (node.is('SelectStmt')) {
      const keys = keysOf(node);
      const expressions = keys.length > 0 ? expressionsOf(node) : [];
      for (const key of keys) {
        for (const expression of expressions) {
          const pairs: Pair[] = [];
          if (sameTree({ [key.type]: key.fields }, { [expression.type]: expression.fields }, pairs)) {
            for (const pair of pairs) {
              link(pair);
            }
          }
        }
      }
    }
    for (const child of node.children()) {
      visit(child);
    }
  };
  visit(stmt);
  return new Map([...earlier.keys()].map((location) => [location, first(location)]));
}
