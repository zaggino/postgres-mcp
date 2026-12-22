import { log } from '../log.ts';
import type { CatalogColumns } from './catalog-columns.ts';
import { collectColumns } from './column-collector.ts';
import { ColumnProfiles } from './column-profile.ts';
import { parameterValue } from './param-values.ts';
import type { ParameterUse } from './parameter-uses.ts';
import type { ParseTree } from './pg-ast.ts';
import { AstNode, parseSql, SqlParseError } from './pg-ast.ts';
import type { SqlExecutor } from './safe-sql.ts';

const HAS_PARAM_PATTERN = /\$\d+/u;
const PARAM_AT_START_PATTERN = /^\$\d+/u;

/** Replaces parameter placeholders with values based on column statistics. */
export class SqlBindParams {
  private readonly columnProfiles: ColumnProfiles;

  private readonly catalogColumns: CatalogColumns;

  constructor(sqlDriver: SqlExecutor, catalogColumns: CatalogColumns) {
    this.columnProfiles = new ColumnProfiles(sqlDriver, catalogColumns);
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
      const profile = column?.table === undefined ? null : await this.columnProfiles.get(column.table, column.name);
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
}
