import type { JsonObject } from '../json.ts';
import type { CatalogColumns } from './catalog-columns.ts';
import { visitNodes } from './column-collector.ts';
import type { AstNode } from './pg-ast.ts';
import type { Place } from './query-scope.ts';
import { placesAt } from './query-scope.ts';

/** A column as it is compared: the level it reads, its FROM item there, and its name. */
export interface Column {
  readonly depth: number;
  readonly item: number | undefined;
  readonly name: string;
}

/** By the `fields` of a node: the column a ColumnRef reads, and the number of query levels a node is written in. */
export interface Placed {
  readonly columns: ReadonlyMap<object, Column>;
  readonly depths: ReadonlyMap<object, number>;
}

/**
 * The place each ColumnRef reads, of those `placesAt` gives: the one in the level where the catalog's search for the
 * column ends, and the innermost when no level can have it.
 */
async function readPlaces(
  columns: readonly (readonly Place[])[],
  catalog: CatalogColumns
): Promise<readonly (Place | undefined)[]> {
  const reached = await catalog.scopesReached(
    // A column that only one level can have needs no catalog.
    columns.map((places) => ({
      column: places[0]?.name ?? '',
      scopes: places.length > 1 ? places.map(({ tables }) => tables) : [],
    }))
  );
  return columns.map((places, column) => places[reached[column] ?? 0]);
}

/**
 * Places the columns of `stmt`. A column without a qualifier in a FROM of several items has the alias of the join that
 * covers them all, else the item the qualifiers written before that name at that level agree on, or none. A star, and a
 * column that no FROM of the statement places, are absent.
 */
export async function placeNodes(stmt: AstNode, catalog: CatalogColumns): Promise<Placed> {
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
      const written = [...(items.get(level)?.get(name) ?? [])];
      // The alias of a USING clause names a column that a FROM item has too, so it counts only when no item is written.
      const sources = written.filter((position) => position >= 0);
      const [only, ...others] = sources.length > 0 ? sources : written;
      columns.set(ref, { depth, item: item ?? (others.length === 0 ? only : undefined), name });
    }
  }
  return { columns, depths };
}
