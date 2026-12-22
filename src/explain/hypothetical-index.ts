import { isDeepStrictEqual } from 'node:util';

import { UsageError, errorMessage } from '../errors.ts';
import { IndexDefinition } from '../sql/index-definition.ts';
import { parseIndexStmt } from '../sql/index-stmt.ts';
import type { IndexStmtParts } from '../sql/index-stmt.ts';
import { loadParser } from '../sql/pg-ast.ts';

/** A hypothetical index as the `explain_query` input schema accepts it, before checkHypotheticalIndexes. */
export interface HypotheticalIndex {
  table: string;
  columns: readonly string[];
  using?: string;
}

/** The index access methods hypopg supports; `bloom` needs the bloom extension. */
export const INDEX_METHODS: readonly string[] = ['btree', 'hash', 'brin', 'bloom'];

/**
 * Checks one hypothetical index from the `explain_query` arguments and returns its definition, with the method in lower
 * case. The table is read from a statement of its own and each column must parse alone as one element. The definition
 * sent to hypopg must then parse as exactly the index on that table with this method and these elements, so no value
 * can change the index through the text around it (a `--` in `table` hiding the method and columns, a comment spanning
 * two entries). Restricted mode checks the elements' expressions itself, when the definition reaches the statement
 * validator.
 */
function checkHypotheticalIndex({ table, columns, using: method = 'btree' }: HypotheticalIndex): IndexDefinition {
  const using = method.toLowerCase();
  if (!INDEX_METHODS.includes(using)) {
    throw new UsageError(
      `Unsupported index method "${method}" for a hypothetical index on ${table}; use one of ${INDEX_METHODS.join(', ')}`
    );
  }
  const invalid = (what: string, reason: string) =>
    new UsageError(`Invalid hypothetical index on ${table}: ${what}: ${reason}`);
  const parse = (what: string, sql: string): IndexStmtParts => {
    try {
      return parseIndexStmt(sql);
    } catch (error) {
      throw invalid(what, errorMessage(error));
    }
  };

  // The newline ends a `--` in `table`, which could otherwise bring its own method and columns.
  const { relation } = parse('table', `CREATE INDEX i ON ${table}\n(c)`);
  const elements = columns.map((column) => {
    const [element, ...rest] = parse(`column ${column}`, `CREATE INDEX i ON t (${column})`).elements;
    if (!element || rest.length > 0) {
      throw invalid(`column ${column}`, 'each entry must be exactly one column or expression');
    }
    return element;
  });

  const definition = IndexDefinition.fromElements(table, columns, using);
  const expected: IndexStmtParts = {
    relation,
    accessMethod: using,
    elements,
    including: [],
    whereClause: undefined,
    unique: false,
  };
  if (!isDeepStrictEqual(parse('definition', definition.definition), expected)) {
    throw invalid(
      'definition',
      'table must be only a table name, and each entry of columns only one column or expression'
    );
  }
  return definition;
}

/** Checks every hypothetical index (see checkHypotheticalIndex); throws UsageError on the first invalid one. */
export async function checkHypotheticalIndexes(indexes: readonly HypotheticalIndex[]): Promise<IndexDefinition[]> {
  await loadParser();
  return indexes.map(checkHypotheticalIndex);
}
