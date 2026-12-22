import { log } from '../log.ts';
import type { CatalogColumns } from './catalog-columns.ts';
import { collectParameters } from './column-collector.ts';
import type { ColumnProfile } from './column-profile.ts';
import { ColumnProfiles } from './column-profile.ts';
import { inferredValue, parameterValue } from './param-values.ts';
import type { ParameterUse, ParameterUseKind } from './parameter-uses.ts';
import type { ParseTree } from './pg-ast.ts';
import { AstNode, parseSql, SqlParseError } from './pg-ast.ts';
import type { SqlExecutor } from './safe-sql.ts';
import { CallRefusedError, isStatementError } from './sql-driver.ts';

const HAS_PARAM_PATTERN = /\$\d+/u;
const PARAM_AT_START_PATTERN = /^\$\d+/u;

/** The uses whose value depends on a type, which Postgres is asked for when neither a cast nor a column gives one. */
const TYPED_USES: ReadonlySet<ParameterUseKind> = new Set([
  'equality',
  'range',
  'lower',
  'upper',
  'beside',
  'container',
  'element',
  'shift',
  'distance',
  'other',
]);

/** One `$n` with the profile of its column and the value the two give. */
interface Occurrence {
  readonly parameter: ParameterUse;
  readonly profile: ColumnProfile | null;
  readonly value: string;
}

/** The query with each `$n` written as `replacement` says, in the order of `occurrences`. */
function splice(
  query: string,
  occurrences: readonly Occurrence[],
  replacement: (occurrence: Occurrence) => string
): string {
  // `ParamRef.location` counts UTF-8 bytes, so the text is cut as bytes.
  const bytes = Buffer.from(query);
  let text = bytes.subarray(0, occurrences[0]?.parameter.location).toString();
  for (const [index, occurrence] of occurrences.entries()) {
    const end = occurrences[index + 1]?.parameter.location;
    const piece = bytes.subarray(occurrence.parameter.location, end).toString();
    const value = replacement(occurrence);
    // A function, since `$` in a replacement string is special and a value may contain it.
    text += piece.replace(PARAM_AT_START_PATTERN, () => value);
  }
  return text;
}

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
    const inferred = tree.stmts.length === 1 ? await this.inferredValues(query, occurrences) : undefined;
    return splice(query, occurrences, (occurrence) => inferred?.get(occurrence) ?? occurrence.value);
  }

  /** Values by the types Postgres infers, for the occurrences that neither a cast nor a column types. */
  private async inferredValues(
    query: string,
    occurrences: readonly Occurrence[]
  ): Promise<ReadonlyMap<Occurrence, string>> {
    const values = new Map<Occurrence, string>();
    const untyped = occurrences.filter(
      ({ parameter, profile }) => !parameter.cast && !profile && TYPED_USES.has(parameter.use)
    );
    if (untyped.length === 0) {
      return values;
    }
    // Every other parameter keeps its value: restricted mode wants a constant LIKE pattern, and `interval $1` does not
    // parse. Each occurrence has its own number, since one `$n` can stand where two types are needed.
    const numbers = new Map(untyped.map((occurrence, index) => [occurrence, `$${index + 1}`]));
    const text = splice(query, occurrences, (occurrence) => numbers.get(occurrence) ?? occurrence.value);
    let types: number[];
    try {
      types = await this.sqlDriver.parameterTypes(text);
    } catch (error) {
      const isAboutQuery =
        isStatementError(error) || error instanceof CallRefusedError || error instanceof SqlParseError;
      if (!isAboutQuery) {
        throw error;
      }
      return values;
    }
    if (types.length !== untyped.length) {
      return values;
    }
    for (const [index, occurrence] of untyped.entries()) {
      const oid = types[index];
      const type = oid === undefined ? null : await this.columnProfiles.ofType(oid);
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
