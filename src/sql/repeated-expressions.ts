import type { JsonObject } from '../json.ts';
import { isJsonObject } from '../json.ts';
import type { AstNode } from './pg-ast.ts';
import type { Level } from './query-scope.ts';
import { levelsOf, namedExpressions, withScope } from './query-scope.ts';

/** `location`, and the bounds of a list, which say where a node is written rather than what it is. */
const LOCATION_FIELD = /location$|list_(?:start|end)$/u;

type Source = Level['scopes'][number]['sources'][number];

/** A column reference, placed at the query level whose FROM it reads. */
interface Column {
  readonly depth: number;
  readonly qualifier: readonly string[];
  readonly name: string;
  /** The qualifiers the statement writes before this name at that level. */
  readonly qualifiers: Set<string>;
}

/** Whether `qualifier` (`t` or `s.t`) can name the FROM item `source`. */
function names(qualifier: readonly string[], source: Source): boolean {
  const [first, second] = qualifier;
  return second === undefined ? source.name === first : source.schema === first && source.name === second;
}

/**
 * The text each ColumnRef of `stmt` is compared by, keyed by its `fields`: the depth of the level it reads and its name,
 * with the qualifier only where the level writes two different ones before that name. A star, and a column that no FROM
 * of the statement places, are absent.
 */
function columnTexts(stmt: AstNode): ReadonlyMap<JsonObject, string> {
  const columns = new Map<JsonObject, Column>();
  /** By the first FROM item of a level, which stands for the level, then by column name. */
  const qualifiers = new Map<Source, Map<string, Set<string>>>();

  const place = (node: AstNode, { scopes }: Level): void => {
    const fields = node.nodes('fields').map((field) => field.string('sval'));
    const name = fields.pop();
    const qualifier = fields.filter((field) => field !== undefined);
    if (name === undefined || qualifier.length !== fields.length || qualifier.length > 2) {
      return;
    }
    // An unqualified name belongs to the innermost level with a FROM.
    const depth = scopes.findLastIndex(({ sources }) =>
      qualifier.length === 0 ? sources.length > 0 : sources.some((source) => names(qualifier, source))
    );
    const level = scopes[depth]?.sources[0];
    if (!level) {
      return;
    }
    const byName = qualifiers.get(level) ?? new Map<string, Set<string>>();
    qualifiers.set(level, byName);
    const written = byName.get(name) ?? new Set();
    byName.set(name, written);
    if (qualifier.length > 0) {
      written.add(JSON.stringify(qualifier));
    }
    columns.set(node.fields, { depth, qualifier, name, qualifiers: written });
  };

  const visit = (node: AstNode, level: Level): void => {
    if (node.is('ColumnRef')) {
      place(node, level);
    } else if (node.is('SelectStmt')) {
      select(node, level);
    } else {
      const { ctes, bodies } = withScope(node.node('withClause'), level);
      for (const body of bodies) {
        visit(body.cte, body.level);
      }
      for (const child of node.children()) {
        if (!child.is('WithClause')) {
          visit(child, { ...level, ctes });
        }
      }
    }
  };

  const select = (node: AstNode, outer: Level): void => {
    const { level, beside, bodies, from } = levelsOf(node, outer);
    const walk = (children: readonly (AstNode | undefined)[], at: Level): void => {
      for (const child of children) {
        if (child) {
          visit(child, at);
        }
      }
    };
    for (const step of from) {
      if ('join' in step) {
        walk([step.join.node('quals')], level);
      } else {
        visit(step.item, step.level);
      }
    }
    walk(
      [
        ...node.nodes('targetList'),
        node.node('whereClause'),
        ...node.nodes('groupClause'),
        node.node('havingClause'),
        ...node.nodes('windowClause'),
        ...node.nodes('distinctClause'),
        ...node.nodes('sortClause'),
      ],
      level
    );
    walk(
      [
        ...node.nodes('valuesLists'),
        node.node('limitOffset'),
        node.node('limitCount'),
        node.node('larg'),
        node.node('rarg'),
      ],
      beside
    );
    for (const body of bodies) {
      visit(body.cte, body.level);
    }
  };

  visit(stmt, { scopes: [], ctes: new Map() });
  return new Map(
    [...columns].map(([fields, { depth, qualifier, name, qualifiers: written }]) => [
      fields,
      JSON.stringify([depth, ...(written.size > 1 ? qualifier : []), name]),
    ])
  );
}

function isPgCatalog(name: unknown): boolean {
  return isJsonObject(name) && isJsonObject(name.String) && name.String.sval === 'pg_catalog';
}

/**
 * Numbers parse trees so that two get one number when they differ only in locations, in their parameters, in a
 * `pg_catalog` before a function name, and in how they spell a column that `columnTexts` reads as one. The text a number
 * stands for names the numbers of the children, not their subtrees, so numbering a long chain of operators stays linear.
 */
class Fingerprints {
  private readonly ids = new Map<string, number>();
  private readonly known = new Map<object, number>();
  private readonly columns: ReadonlyMap<JsonObject, string>;

  constructor(columns: ReadonlyMap<JsonObject, string>) {
    this.columns = columns;
  }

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
            .map(([key, value]) => this.entry(key, value))
            .join(',');
      id = this.ids.get(text) ?? this.ids.size;
      this.ids.set(text, id);
      this.known.set(tree, id);
    }
    return id;
  }

  private entry(key: string, value: unknown): string {
    if (key === 'ParamRef') {
      return key;
    }
    const column = key === 'ColumnRef' && isJsonObject(value) ? this.columns.get(value) : undefined;
    if (column !== undefined) {
      return `${key}:${column}`;
    }
    const isCatalogName = key === 'funcname' && Array.isArray(value) && value.length === 2 && isPgCatalog(value[0]);
    return `${key}:${this.part(isCatalogName ? value.slice(1) : value)}`;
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
  const fingerprints = new Fingerprints(columnTexts(stmt));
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
  /** Links the parameters of `copy` with those at `locations`, one by one. */
  const linkCopy = (locations: readonly number[], copy: AstNode): void => {
    for (const [index, location] of parameterLocations(copy).entries()) {
      link(locations[index] ?? location, location);
    }
  };
  /** Adds `keys` to `found`, by fingerprint, linking each one that equals a key already there. */
  const addKeys = (found: Map<number, readonly number[]>, keys: readonly AstNode[]): void => {
    for (const key of keys) {
      const fingerprint = fingerprints.of(key);
      const locations = found.get(fingerprint);
      if (locations) {
        linkCopy(locations, key);
      } else {
        found.set(fingerprint, parameterLocations(key));
      }
    }
  };
  /** Links `node` and the nodes under it with the keys they repeat. `repeatable` holds those of the levels around. */
  const visit = (node: AstNode, repeatable: ReadonlyMap<number, readonly number[]>): void => {
    const repeated = repeatable.size > 0 ? repeatable.get(fingerprints.of(node)) : undefined;
    if (repeated) {
      linkCopy(repeated, node);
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
        const locations = found.get(fingerprints.of(arg));
        if (locations) {
          linkCopy(locations, arg);
        }
      }
    }
    for (const child of node.children()) {
      visit(child, clauses.has(child.fields) ? inClauses : repeatable);
    }
  };
  visit(stmt, new Map());
  return new Map([...earlier.keys()].map((location) => [location, first(location)]));
}
