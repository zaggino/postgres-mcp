import { isDeepStrictEqual } from 'node:util';

import { UsageError, errorMessage } from '../errors.ts';
import { IndexDefinition, parseIndexStmt } from '../sql/index-definition.ts';
import type { IndexStmtParts } from '../sql/index-definition.ts';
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
 * case. The table and each column are parsed on their own in a reference statement, and must change nothing in it but
 * the table or the one element; the definition sent to hypopg must then parse as that statement with this table,
 * method and elements. So no value can change the index through the text around it (a `--` in `table` hiding the
 * method and columns, a comment spanning two entries). Restricted mode checks the elements' expressions itself, when
 * the definition reaches the statement validator.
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

  const reference = parse('reference', 'CREATE INDEX i ON t (c)');
  const tableParts = parse('table', `CREATE INDEX i ON ${table} (c)`);
  if (!isDeepStrictEqual({ ...tableParts, relation: reference.relation }, reference)) {
    throw invalid('table', 'must be only a table name, optionally schema-qualified');
  }
  const elements = columns.map((column) => {
    const columnParts = parse(`column ${column}`, `CREATE INDEX i ON t (${column})`);
    const [element, ...rest] = columnParts.elements;
    if (
      !element ||
      rest.length > 0 ||
      !isDeepStrictEqual({ ...columnParts, elements: reference.elements }, reference)
    ) {
      throw invalid(`column ${column}`, 'each entry must be exactly one column or expression');
    }
    return element;
  });

  const definition = new IndexDefinition(table, columns, using, columns);
  const expected = { ...reference, relation: tableParts.relation, accessMethod: using, elements };
  if (!isDeepStrictEqual(parse('definition', definition.definition), expected)) {
    throw invalid(
      'definition',
      'table, columns and using must each be only a table, a column or expression, and a method'
    );
  }
  return definition;
}

/** Checks every hypothetical index (see checkHypotheticalIndex); throws UsageError on the first invalid one. */
export async function checkHypotheticalIndexes(indexes: readonly HypotheticalIndex[]): Promise<IndexDefinition[]> {
  await loadParser();
  return indexes.map(checkHypotheticalIndex);
}
