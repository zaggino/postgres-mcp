import pg from 'pg';

import * as cell from './cells.ts';
import { codePoints } from './occurrences.ts';
import { requireOneStatement } from './one-statement.ts';
import type { ParameterTypesOptions, SqlDriver } from './sql-driver.ts';

const refusalPlaces = new WeakMap<object, number>();

/**
 * Where Postgres refused a statement given to `inferParameterTypes`, as the number of code points from that place to the
 * end of the statement, which no prefix of the statement changes.
 */
export function refusedFromEnd(error: unknown): number | undefined {
  return error instanceof pg.DatabaseError ? refusalPlaces.get(error) : undefined;
}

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
      const prepare = `PREPARE postgres_mcp_types AS ${query}`;
      try {
        await tx.executeResultSet(prepare);
      } catch (error) {
        // `position` counts code points from 1 in the text sent.
        if (error instanceof pg.DatabaseError && error.position !== undefined) {
          refusalPlaces.set(error, codePoints(prepare).length - Number(error.position) + 1);
        }
        throw error;
      }
      // The operator is qualified because the search_path is untrusted in unrestricted mode.
      const lookup = await tx.executeResultSet(
        "SELECT parameter_types::pg_catalog.oid[] AS parameter_types FROM pg_catalog.pg_prepared_statements WHERE name OPERATOR(pg_catalog.=) 'postgres_mcp_types'"
      );
      return lookup.rows;
    },
    { restrictedSession, readOnly: true, precheck }
  );
  return cell.numberArray(cell.single(rows), 'parameter_types');
}
