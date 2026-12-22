import { errorMessage } from '../errors.ts';
import { log } from '../log.ts';
import type { CatalogColumns } from './catalog-columns.ts';
import type { ParameterUse } from './column-collector.ts';
import { collectColumns } from './column-collector.ts';
import type { ColumnProfile } from './param-values.ts';
import { parameterValue, toColumnProfile } from './param-values.ts';
import type { ParseTree } from './pg-ast.ts';
import { AstNode, parseSql, SqlParseError } from './pg-ast.ts';
import type { SqlExecutor } from './safe-sql.ts';
import { SafeSqlDriver } from './safe-sql.ts';

const HAS_PARAM_PATTERN = /\$\d+/u;
const PARAM_AT_START_PATTERN = /^\$\d+/u;

/**
 * The column is found by table oid and name, which also covers a materialized view. A domain is read as its base type.
 * pg_stats is keyed by names, so those are matched too.
 */
const PROFILE_QUERY = `
            SELECT n.nspname AS type_schema,
                   t.typname AS type_name,
                   s.most_common_vals AS common_vals,
                   s.most_common_freqs AS common_freqs,
                   s.histogram_bounds
            FROM pg_catalog.pg_attribute a
            JOIN pg_catalog.pg_type d ON d.oid = a.atttypid
            JOIN pg_catalog.pg_type t ON t.oid = CASE WHEN d.typtype = 'd' THEN d.typbasetype ELSE d.oid END
            JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
            LEFT JOIN pg_catalog.pg_stats s
              ON s.schemaname = {} AND s.tablename = {} AND s.attname = {}
            WHERE a.attrelid = {}::oid AND a.attname = {} AND NOT a.attisdropped
            `;

/** Replaces parameter placeholders with values based on column statistics. */
export class SqlBindParams {
  private readonly sqlDriver: SqlExecutor;
  private readonly columnProfileCache = new Map<string, ColumnProfile | null>();

  private readonly catalogColumns: CatalogColumns;

  constructor(sqlDriver: SqlExecutor, catalogColumns: CatalogColumns) {
    this.sqlDriver = sqlDriver;
    this.catalogColumns = catalogColumns;
  }

  /**
   * Replace parameter placeholders with appropriate values based on column
   * statistics. This handles queries from pg_stat_statements where literals
   * have been replaced with $1, $2, etc. Nothing else in the text changes, and
   * a query the parser cannot read is returned as it is.
   */
  async replaceParameters(query: string): Promise<string> {
    if (!HAS_PARAM_PATTERN.test(query)) {
      return query;
    }

    let tree: ParseTree;
    try {
      tree = await parseSql(query);
    } catch (error) {
      if (!(error instanceof SqlParseError)) {
        throw error;
      }
      log('WARNING', `Cannot bind the parameters of a query that does not parse: ${error.message}`);
      return query;
    }

    // `ParamRef.location` counts UTF-8 bytes, so the text is cut as bytes.
    const bytes = Buffer.from(query);
    const parameters = await this.parameters(tree);
    let bound = bytes.subarray(0, parameters[0]?.location).toString();
    for (const [index, parameter] of parameters.entries()) {
      const piece = bytes.subarray(parameter.location, parameters[index + 1]?.location).toString();
      const { column } = parameter;
      const profile = column?.table === undefined ? null : await this.getColumnProfile(column.table, column.name);
      const value = parameterValue(parameter, profile);
      // A function, since `$` in a replacement string is special and a value may contain it.
      bound += piece.replace(PARAM_AT_START_PATTERN, () => value);
    }
    return bound;
  }

  /** The parameters of every statement, in the order they are written. */
  private async parameters(tree: ParseTree): Promise<ParameterUse[]> {
    const parameters: ParameterUse[] = [];
    for (const { stmt } of tree.stmts) {
      const node = AstNode.from(stmt);
      if (node) {
        const usage = await collectColumns(node, this.catalogColumns);
        parameters.push(...usage.parameters);
      }
    }
    return parameters;
  }

  /** The type and pg_stats statistics of a column (cached, including misses). */
  private async getColumnProfile(tableName: string, columnName: string): Promise<ColumnProfile | null> {
    const cacheKey = `${tableName}.${columnName}`;
    const cached = this.columnProfileCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const profile = await this.loadColumnProfile(tableName, columnName);
    this.columnProfileCache.set(cacheKey, profile);
    return profile;
  }

  private async loadColumnProfile(tableName: string, columnName: string): Promise<ColumnProfile | null> {
    try {
      const table = await this.catalogColumns.table(tableName);
      if (!table) {
        return null;
      }
      const [row] = await SafeSqlDriver.executeParamQuery(this.sqlDriver, PROFILE_QUERY, [
        table.schema,
        table.relname,
        columnName,
        table.oid,
        columnName,
      ]);
      return row ? toColumnProfile(row) : null;
    } catch (error) {
      log('WARNING', `Error getting column statistics for ${tableName}.${columnName}: ${errorMessage(error)}`);
      return null;
    }
  }
}
