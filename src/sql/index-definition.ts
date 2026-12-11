import type { JsonObject } from '../json.ts';
import { isJsonObject } from '../json.ts';
import { asWrappedNode, keywordCategory, parseSqlSync } from './pg-ast.ts';

const NAME_UNSAFE = /[^\p{L}\p{N}_]+/gu;
const CONSECUTIVE_UNDERSCORES = /_{2,}/gu;
const TRAILING_UNDERSCORES = /_+$/u;
const PLAIN_IDENTIFIER = /^[a-z_][a-z0-9_]*$/u;
const BARE_KEYWORD_CATEGORIES: ReadonlySet<string> = new Set(['NO_KEYWORD', 'UNRESERVED_KEYWORD']);

/** Text usable in an unquoted identifier: every run of other characters becomes one underscore, none at the end. */
function namePart(text: string): string {
  return text.replaceAll(NAME_UNSAFE, '_').replaceAll(CONSECUTIVE_UNDERSCORES, '_').replace(TRAILING_UNDERSCORES, '');
}

/** `name` as Postgres `quote_ident` writes it: bare only when plain lowercase and at most an unreserved keyword. */
function quoteIdentifier(name: string): string {
  return PLAIN_IDENTIFIER.test(name) && BARE_KEYWORD_CATEGORIES.has(keywordCategory(name))
    ? name
    : `"${name.replaceAll('"', '""')}"`;
}

/**
 * The IndexStmt fields of `CREATE [UNIQUE] INDEX [name] ON table USING method (elements) [INCLUDE (...)] [WHERE ...]`,
 * the fields of its table (`ONLY` sets `inh` to false; `relpersistence` is always present) and of each element.
 */
const INDEX_STMT_FIELDS: ReadonlySet<string> = new Set([
  'idxname',
  'relation',
  'accessMethod',
  'indexParams',
  'indexIncludingParams',
  'whereClause',
  'unique',
]);
const RELATION_FIELDS: ReadonlySet<string> = new Set(['schemaname', 'relname', 'inh', 'relpersistence']);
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

/** The parse tree without its source positions, so two parses of the same index compare equal. */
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

function indexElements(params: unknown): JsonObject[] {
  const list: readonly unknown[] = Array.isArray(params) ? params : [];
  return list.map((param) => {
    const elem = asWrappedNode(param);
    if (elem?.type !== 'IndexElem' || !hasOnlyFields(elem.fields, INDEX_ELEM_FIELDS)) {
      throw new Error('an index element has options other than collation, operator class and ordering');
    }
    return elem.fields;
  });
}

/** A CREATE INDEX statement's parts, without source positions. */
export interface IndexStmtParts {
  relation: JsonObject;
  accessMethod: string;
  /** The IndexElem fields of each element. */
  elements: JsonObject[];
  /** The IndexElem fields of each INCLUDE column. */
  including: JsonObject[];
  /** The predicate of a partial index. */
  whereClause: unknown;
  unique: boolean;
}

/**
 * Parses `sql` as exactly one `CREATE [UNIQUE] INDEX` on a table (optionally schema-qualified, not `ONLY`), with at
 * most an INCLUDE list and a predicate besides its elements, and no element options beyond collation, operator class
 * and ordering. Throws an Error naming what is wrong; the parser must be loaded (`loadParser`).
 */
export function parseIndexStmt(sql: string): IndexStmtParts {
  const { stmts } = parseSqlSync(sql);
  const [raw] = stmts;
  const stmt = stmts.length === 1 && raw ? asWrappedNode(withoutLocations(raw.stmt)) : undefined;
  const fields = stmt?.type === 'IndexStmt' && hasOnlyFields(stmt.fields, INDEX_STMT_FIELDS) ? stmt.fields : undefined;
  if (typeof fields?.accessMethod !== 'string') {
    throw new Error('not a single CREATE INDEX without storage options');
  }
  const { relation } = fields;
  if (!(isJsonObject(relation) && hasOnlyFields(relation, RELATION_FIELDS) && relation.inh === true)) {
    throw new Error('the table must be a table name, optionally schema-qualified');
  }
  return {
    relation,
    accessMethod: fields.accessMethod,
    elements: indexElements(fields.indexParams),
    including: indexElements(fields.indexIncludingParams),
    whereClause: fields.whereClause,
    unique: fields.unique === true,
  };
}

/**
 * Immutable index configuration. `table` is SQL name text. `columns` are column names, written into the definition
 * quoted where needed (the parser must then be loaded); `fromElements` builds one whose columns are SQL element text.
 */
export class IndexDefinition {
  readonly table: string;
  readonly columns: readonly string[];
  readonly using: string;
  readonly #verbatim: boolean;

  constructor(table: string, columns: readonly string[], using = 'btree', verbatim = false) {
    this.table = table;
    this.columns = Object.freeze([...columns]);
    this.using = using;
    this.#verbatim = verbatim;
    Object.freeze(this);
  }

  /** An index whose columns are SQL element text (`lower(email)`, `a DESC`), written into the definition as given. */
  static fromElements(table: string, elements: readonly string[], using = 'btree'): IndexDefinition {
    return new IndexDefinition(table, elements, using, true);
  }

  /** Stable value-equality key for use in Map/Set. */
  get key(): string {
    return JSON.stringify([this.table, this.columns, this.using]);
  }

  get definition(): string {
    const elements = this.#verbatim ? this.columns : this.columns.map(quoteIdentifier);
    return `CREATE INDEX ${this.name} ON ${this.table} USING ${this.using} (${elements.join(', ')})`;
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

/** The indexes without duplicates by `key`, first occurrence kept. */
export function uniqueIndexes(indexes: readonly IndexDefinition[]): IndexDefinition[] {
  return [...new Map(indexes.map((idx) => [idx.key, idx])).values()];
}
