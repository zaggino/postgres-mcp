import { errorMessage } from '../errors.ts';
import { log } from '../log.ts';
import type { CatalogColumns } from './catalog-columns.ts';
import type { ParameterUse } from './column-collector.ts';
import { collectColumns } from './column-collector.ts';
import type { ColumnStats } from './param-values.ts';
import { parameterValue, toColumnStats } from './param-values.ts';
import type { ParseTree } from './pg-ast.ts';
import { AstNode, parseSql, SqlParseError } from './pg-ast.ts';
import type { SqlExecutor } from './safe-sql.ts';
import { SafeSqlDriver } from './safe-sql.ts';

const HAS_PARAM_PATTERN = /\$\d+/u;
const PARAM_AT_PATTERN = /\$\d+/uy;

/** The parameters are the schema and table name the catalog resolved, and the column: schema and table are matched, never the bare name. */
const STATS_QUERY = `
            SELECT col.udt_schema AS type_schema,
                   col.udt_name AS type_name,
                   s.most_common_vals AS common_vals,
                   s.most_common_freqs AS common_freqs,
                   s.histogram_bounds
            FROM information_schema.columns col
            LEFT JOIN pg_catalog.pg_stats s
              ON col.table_schema = s.schemaname AND col.table_name = s.tablename AND col.column_name = s.attname
            WHERE col.table_schema = {} AND col.table_name = {} AND col.column_name = {}
            `;

/** Replaces parameter placeholders with values based on column statistics. */
export class SqlBindParams {
  private readonly sqlDriver: SqlExecutor;
  private readonly columnStatsCache = new Map<string, ColumnStats | null>();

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
    let bound = '';
    let copied = 0;
    for (const parameter of await this.parameters(tree)) {
      const start = bytes.subarray(0, parameter.location).toString().length;
      PARAM_AT_PATTERN.lastIndex = start;
      const written = PARAM_AT_PATTERN.exec(query)?.[0];
      if (written === undefined) {
        continue;
      }
      const { column } = parameter;
      const stats = column?.table === undefined ? null : await this.getColumnStatistics(column.table, column.name);
      bound += query.slice(copied, start) + parameterValue(parameter, stats);
      copied = start + written.length;
    }
    return bound + query.slice(copied);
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

  /** Statistics for a column from pg_stats (cached, including misses). */
  private async getColumnStatistics(tableName: string, columnName: string): Promise<ColumnStats | null> {
    const cacheKey = `${tableName}.${columnName}`;
    const cached = this.columnStatsCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const stats = await this.loadColumnStatistics(tableName, columnName);
    this.columnStatsCache.set(cacheKey, stats);
    return stats;
  }

  private async loadColumnStatistics(tableName: string, columnName: string): Promise<ColumnStats | null> {
    try {
      const table = await this.catalogColumns.table(tableName);
      if (!table) {
        return null;
      }
      const [row] = await SafeSqlDriver.executeParamQuery(this.sqlDriver, STATS_QUERY, [
        table.schema,
        table.relname,
        columnName,
      ]);
      return row ? toColumnStats(row) : null;
    } catch (error) {
      log('WARNING', `Error getting column statistics for ${tableName}.${columnName}: ${errorMessage(error)}`);
      return null;
    }
  }
}
