import * as cell from './cells.ts';
import { requireOneStatement } from './one-statement.ts';
import type { ParameterTypesOptions, SqlDriver } from './sql-driver.ts';

/** The OIDs of the types Postgres infers for `$1`, `$2` and so on of one statement, read by preparing it. */
export async function inferParameterTypes(
  driver: Pick<SqlDriver, 'transaction'>,
  query: string,
  { restrictedSession, precheck }: ParameterTypesOptions
): Promise<number[]> {
  // Before anything is sent: in `PREPARE name AS a; b`, Postgres would run b.
  await requireOneStatement(query);
  // Read-only also sets standard_conforming_strings, so Postgres splits statements as the parser does.
  const rows = await driver.transaction(
    async (tx) => {
      await tx.executeResultSet(`PREPARE postgres_mcp_types AS ${query}`, null, { precheck });
      // The operator is qualified because the search_path is untrusted in unrestricted mode.
      const lookup = await tx.executeResultSet(
        "SELECT parameter_types::pg_catalog.oid[] AS parameter_types FROM pg_catalog.pg_prepared_statements WHERE name OPERATOR(pg_catalog.=) 'postgres_mcp_types'"
      );
      return lookup.rows;
    },
    { restrictedSession, readOnly: true }
  );
  return cell.numberArray(cell.single(rows), 'parameter_types');
}
