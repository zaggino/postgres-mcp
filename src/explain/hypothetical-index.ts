import { UsageError, errorMessage } from '../errors.ts';
import { isJsonObject } from '../json.ts';
import { IndexDefinition } from '../sql/index-definition.ts';
import { asWrappedNode, loadParser, parseSqlSync } from '../sql/pg-ast.ts';
import { validateParseTreeFragment } from '../sql/safe-sql.ts';
import type { HypotheticalIndex } from './explain-plan.ts';

/** The index access methods built into PostgreSQL, and `bloom`, the contrib method hypopg also supports. */
const INDEX_METHODS = new Set(['btree', 'hash', 'gist', 'spgist', 'gin', 'brin', 'bloom']);

/** The only IndexStmt and RangeVar fields a plain `CREATE INDEX name ON table USING method (...)` has. */
const INDEX_STMT_FIELDS = new Set(['idxname', 'relation', 'accessMethod', 'indexParams']);
const RELATION_FIELDS = new Set(['schemaname', 'relname', 'inh', 'relpersistence', 'location']);

function hasOnlyFields(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

/**
 * Checks one hypothetical index from the `explain_query` arguments and returns it with its method in lower case. The
 * definition sent to hypopg must parse as exactly one plain `CREATE INDEX` on a table (optionally schema-qualified)
 * with one index element per given column: no predicate, INCLUDE list, storage options or extra statements smuggled in
 * through a value. In restricted mode each column expression must also pass the restricted-mode allowlists, because
 * the definition reaches Postgres as a string literal the statement validator never looks inside.
 */
function checkHypotheticalIndex(index: HypotheticalIndex, restricted: boolean): HypotheticalIndex {
  const using = (index.using ?? 'btree').toLowerCase();
  if (!INDEX_METHODS.has(using)) {
    throw new UsageError(
      `Unsupported index method "${index.using ?? ''}" for a hypothetical index on ${index.table}; use one of ${[...INDEX_METHODS].join(', ')}`
    );
  }
  const checked = { table: index.table, columns: index.columns, using };
  const { definition } = new IndexDefinition(checked.table, checked.columns, checked.using);
  const invalid = (reason: string) =>
    new UsageError(`Invalid hypothetical index on ${index.table} (${index.columns.join(', ')}): ${reason}`);

  let stmts;
  try {
    ({ stmts } = parseSqlSync(definition));
  } catch (error) {
    throw invalid(errorMessage(error));
  }
  const [raw] = stmts;
  const stmt = stmts.length === 1 && raw ? asWrappedNode(raw.stmt) : undefined;
  if (stmt?.type !== 'IndexStmt' || !hasOnlyFields(stmt.fields, INDEX_STMT_FIELDS)) {
    throw invalid('table, columns and using must form a single plain CREATE INDEX');
  }
  const { relation, indexParams } = stmt.fields;
  if (!(isJsonObject(relation) && hasOnlyFields(relation, RELATION_FIELDS) && relation.inh === true)) {
    throw invalid('table must be a table name, optionally schema-qualified');
  }
  if (!Array.isArray(indexParams) || indexParams.length !== index.columns.length) {
    throw invalid('each entry of columns must be exactly one column or expression');
  }
  if (restricted) {
    for (const param of indexParams) {
      try {
        validateParseTreeFragment(asWrappedNode(param)?.fields.expr);
      } catch (error) {
        throw invalid(`not allowed in restricted mode: ${errorMessage(error)}`);
      }
    }
  }
  return checked;
}

/** Checks every hypothetical index (see checkHypotheticalIndex); throws UsageError on the first invalid one. */
export async function checkHypotheticalIndexes(
  indexes: readonly HypotheticalIndex[],
  restricted: boolean
): Promise<HypotheticalIndex[]> {
  await loadParser();
  return indexes.map((index) => checkHypotheticalIndex(index, restricted));
}
