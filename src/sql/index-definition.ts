const NAME_UNSAFE = /[^\p{L}\p{N}_]+/gu;
const CONSECUTIVE_UNDERSCORES = /_{2,}/gu;
const TRAILING_UNDERSCORES = /_+$/u;

/** Text usable in an unquoted identifier: every run of other characters becomes one underscore. */
function namePart(text: string): string {
  return text.replaceAll(NAME_UNSAFE, '_').replaceAll(CONSECUTIVE_UNDERSCORES, '_');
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
    const cleanedColumns = this.columns.map((col) => namePart(col).replace(TRAILING_UNDERSCORES, ''));
    const columnPart = cleanedColumns.join('_');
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
