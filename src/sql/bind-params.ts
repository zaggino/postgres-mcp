import { log } from '../log.ts';
import type { CatalogColumns } from './catalog-columns.ts';
import { collectParameters } from './column-collector.ts';
import { ColumnProfiles } from './column-profile.ts';
import type { Occurrence } from './occurrences.ts';
import { splice } from './occurrences.ts';
import { inferredValue, needsInferredType, parameterValue } from './param-values.ts';
import type { ParameterUse } from './parameter-uses.ts';
import type { ParseTree } from './pg-ast.ts';
import { AstNode, parseSql, SqlParseError } from './pg-ast.ts';
import { repeatedParameters } from './repeated-expressions.ts';
import type { SqlExecutor } from './safe-sql.ts';
import { inferTypes } from './type-inference.ts';

const HAS_PARAM_PATTERN = /\$\d+/u;

/** Replaces parameter placeholders with values based on column statistics and parameter types. */
export class SqlBindParams {
  private readonly columnProfiles: ColumnProfiles;

  private readonly catalogColumns: CatalogColumns;

  private readonly sqlDriver: SqlExecutor;

  constructor(sqlDriver: SqlExecutor, catalogColumns: CatalogColumns) {
    this.columnProfiles = new ColumnProfiles(sqlDriver, catalogColumns);
    this.catalogColumns = catalogColumns;
    this.sqlDriver = sqlDriver;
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

    const occurrences: Occurrence[] = [];
    for (const parameter of await this.parameters(tree)) {
      const { column } = parameter;
      const profile = column?.table === undefined ? null : await this.columnProfiles.get(column.table, column.name);
      occurrences.push({ parameter, profile, value: parameterValue(parameter, profile) });
    }
    // PREPARE takes one statement.
    const stmt = tree.stmts.length === 1 ? AstNode.from(tree.stmts[0]?.stmt) : undefined;
    const inferred = stmt && (await this.inferredValues(query, stmt, occurrences));
    return splice(query, occurrences, (occurrence) => inferred?.get(occurrence) ?? occurrence.value);
  }

  /** Values by the types Postgres infers, for the occurrences that neither a cast nor a column types. */
  private async inferredValues(
    query: string,
    stmt: AstNode,
    occurrences: readonly Occurrence[]
  ): Promise<ReadonlyMap<Occurrence, string>> {
    const values = new Map<Occurrence, string>();
    const untyped = occurrences.filter(({ parameter, profile }) => needsInferredType(parameter, profile));
    if (untyped.length === 0) {
      return values;
    }
    const copies = await repeatedParameters(stmt, this.catalogColumns);
    // Each occurrence has its own number, since one `$n` can stand where two types are needed. The copies of a
    // parameter in a repeated expression share one. Possible copies are grouped first, and each group holds its sure ones.
    const groups = [
      ...Map.groupBy(
        untyped,
        ({ parameter }) => copies.possible.get(parameter.location) ?? parameter.location
      ).values(),
    ].map((group) => [
      ...Map.groupBy(group, ({ parameter }) => copies.sure.get(parameter.location) ?? parameter.location).values(),
    ]);
    for (const [occurrence, oid] of await inferTypes(this.sqlDriver, query, occurrences, groups)) {
      const type = await this.columnProfiles.ofType(oid);
      if (type) {
        values.set(occurrence, inferredValue(occurrence.parameter, type));
      }
    }
    return values;
  }

  /** The parameters of every statement, in the order they are written. */
  private async parameters(tree: ParseTree): Promise<ParameterUse[]> {
    const parameters: ParameterUse[] = [];
    for (const { stmt } of tree.stmts) {
      const node = AstNode.from(stmt);
      if (node) {
        parameters.push(...(await collectParameters(node, this.catalogColumns)));
      }
    }
    return parameters;
  }
}
