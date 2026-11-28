import { isDeepStrictEqual } from 'node:util';

import { UsageError, errorMessage } from '../errors.ts';
import { isJsonObject } from '../json.ts';
import { IndexDefinition, parsePlainIndexStmt } from '../sql/index-definition.ts';
import type { PlainIndexStmt } from '../sql/index-definition.ts';
import { loadParser } from '../sql/pg-ast.ts';
import type { HypotheticalIndex } from './explain-plan.ts';

/** The index access methods built into PostgreSQL, and `bloom`, the contrib method hypopg also supports. */
const INDEX_METHODS: ReadonlySet<string> = new Set(['btree', 'hash', 'gist', 'spgist', 'gin', 'brin', 'bloom']);

/** The parse tree without its source positions, which differ between the pieces and the whole definition. */
function withoutLocations(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(withoutLocations);
  }
  if (!isJsonObject(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'location')
      .map(([key, field]) => [key, withoutLocations(field)])
  );
}

/**
 * Checks one hypothetical index from the `explain_query` arguments and returns its definition, with the method in lower
 * case. The table and each column are parsed on their own, and the definition sent to hypopg must parse as a plain
 * `CREATE INDEX` with exactly that table, the given method and those elements, so no value can change the index
 * through the text around it (a `--` in `table` hiding the method and columns, a comment spanning two entries).
 * Restricted mode checks the elements' expressions itself, when the definition reaches the statement validator.
 */
function checkHypotheticalIndex({ table, columns, using: method = 'btree' }: HypotheticalIndex): IndexDefinition {
  const using = method.toLowerCase();
  if (!INDEX_METHODS.has(using)) {
    throw new UsageError(
      `Unsupported index method "${method}" for a hypothetical index on ${table}; use one of ${[...INDEX_METHODS].join(', ')}`
    );
  }
  const parse = (what: string, sql: string): PlainIndexStmt => {
    try {
      return parsePlainIndexStmt(sql);
    } catch (error) {
      throw new UsageError(`Invalid hypothetical index on ${table}: ${what}: ${errorMessage(error)}`);
    }
  };

  const { relation } = parse('table', `CREATE INDEX i ON ${table} (c)`);
  const elements = columns.map((column) => {
    const [element, ...rest] = parse(`column ${column}`, `CREATE INDEX i ON t (${column})`).elements;
    if (!element || rest.length > 0) {
      throw new UsageError(
        `Invalid hypothetical index on ${table}: column ${column}: each entry must be exactly one column or expression`
      );
    }
    return element;
  });

  const definition = new IndexDefinition(table, columns, using);
  const parsed = parse('definition', definition.definition);
  if (
    parsed.accessMethod !== using ||
    !isDeepStrictEqual(withoutLocations(parsed.relation), withoutLocations(relation)) ||
    !isDeepStrictEqual(withoutLocations(parsed.elements), withoutLocations(elements))
  ) {
    throw new UsageError(
      `Invalid hypothetical index on ${table}: table, columns and using must each be only a table, a column or expression, and an index method`
    );
  }
  return definition;
}

/** Checks every hypothetical index (see checkHypotheticalIndex); throws UsageError on the first invalid one. */
export async function checkHypotheticalIndexes(indexes: readonly HypotheticalIndex[]): Promise<IndexDefinition[]> {
  await loadParser();
  return indexes.map(checkHypotheticalIndex);
}
