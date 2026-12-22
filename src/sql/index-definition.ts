import { keywordCategory } from './pg-ast.ts';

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
