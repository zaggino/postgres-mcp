import type { JsonObject } from '../json.ts';
import { isJsonObject } from '../json.ts';
import { asWrappedNode, parseSqlSync } from './pg-ast.ts';

const NAME_UNSAFE = /[^\p{L}\p{N}_]+/gu;
const CONSECUTIVE_UNDERSCORES = /_{2,}/gu;
const TRAILING_UNDERSCORES = /_+$/u;

/** Text usable in an unquoted identifier: every run of other characters becomes one underscore, none at the end. */
function namePart(text: string): string {
  return text.replaceAll(NAME_UNSAFE, '_').replaceAll(CONSECUTIVE_UNDERSCORES, '_').replace(TRAILING_UNDERSCORES, '');
}

/** The fields of a plain `CREATE INDEX name ON table USING method (elements)`, of its table and of each element. */
const INDEX_STMT_FIELDS: ReadonlySet<string> = new Set(['idxname', 'relation', 'accessMethod', 'indexParams']);
const RELATION_FIELDS: ReadonlySet<string> = new Set(['schemaname', 'relname', 'inh', 'relpersistence', 'location']);
const INDEX_ELEM_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'expr',
  'collation',
  'opclass',
  'ordering',
  'nulls_ordering',
]);

function hasOnlyFields(value: JsonObject, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

/** A plain CREATE INDEX: its table, method and elements. */
export interface PlainIndexStmt {
  relation: JsonObject;
  accessMethod: string;
  /** The IndexElem fields of each element. */
  elements: JsonObject[];
}

/**
 * Parses `sql` as exactly one plain `CREATE INDEX [name] ON [schema.]table USING method (elements)`: no predicate,
 * INCLUDE list, storage options, UNIQUE, ONLY or other clause, and no element options beyond collation, operator class
 * and ordering. Throws an Error naming what is wrong; the parser must be loaded (`loadParser`).
 */
export function parsePlainIndexStmt(sql: string): PlainIndexStmt {
  const { stmts } = parseSqlSync(sql);
  const [raw] = stmts;
  const stmt = stmts.length === 1 && raw ? asWrappedNode(raw.stmt) : undefined;
  if (stmt?.type !== 'IndexStmt' || !hasOnlyFields(stmt.fields, INDEX_STMT_FIELDS)) {
    throw new Error('not a single plain CREATE INDEX');
  }
  const { relation, accessMethod, indexParams } = stmt.fields;
  if (!(isJsonObject(relation) && hasOnlyFields(relation, RELATION_FIELDS) && relation.inh === true)) {
    throw new Error('the table must be a table name, optionally schema-qualified');
  }
  if (typeof accessMethod !== 'string' || !Array.isArray(indexParams)) {
    throw new Error('not a single plain CREATE INDEX');
  }
  const elements = indexParams.map((param) => {
    const elem = asWrappedNode(param);
    if (elem?.type !== 'IndexElem' || !hasOnlyFields(elem.fields, INDEX_ELEM_FIELDS)) {
      throw new Error('an index element has options other than collation, operator class and ordering');
    }
    return elem.fields;
  });
  return { relation, accessMethod, elements };
}

/** Immutable index configuration. */
export class IndexDefinition {
  readonly table: string;
  readonly columns: readonly string[];
  readonly using: string;

  constructor(table: string, columns: readonly string[], using = 'btree') {
    this.table = table;
    this.columns = Object.freeze([...columns]);
    this.using = using;
    Object.freeze(this);
  }

  /** Stable value-equality key for use in Map/Set. */
  get key(): string {
    return JSON.stringify([this.table, this.columns, this.using]);
  }

  get definition(): string {
    return `CREATE INDEX ${this.name} ON ${this.table} USING ${this.using} (${this.columns.join(', ')})`;
  }

  get name(): string {
    // A qualified or quoted table and expressions like LOWER(col) must still yield a valid unquoted index name
    const columnPart = this.columns.map(namePart).join('_');
    const suffix = this.using === 'btree' ? '' : `_${namePart(this.using)}`;
    return `postgres_mcp_idx_${namePart(this.table)}_${columnPart}_${this.columns.length}${suffix}`;
  }

  toDict(): {
    table: string;
    columns: string[];
    using: string;
    definition: string;
  } {
    return {
      table: this.table,
      columns: [...this.columns],
      using: this.using,
      definition: this.definition,
    };
  }

  toString(): string {
    return this.definition;
  }
}
