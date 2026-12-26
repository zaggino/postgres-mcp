import pg from 'pg';

import * as cell from './cells.ts';
import { codePoints } from './occurrences.ts';
import { requireOneStatement } from './one-statement.ts';
import type { ParameterTypesOptions, SqlDriver } from './sql-driver.ts';

/** A statement `parameterTypes` was refused at a place Postgres names, which is `fromEnd` code points before its end. */
export class StatementRefusedError extends Error {
  readonly fromEnd: number;

  constructor(cause: pg.DatabaseError, fromEnd: number) {
    super(cause.message, { cause });
    this.name = 'StatementRefusedError';
    this.fromEnd = fromEnd;
  }
}

/**
 * The OIDs of the types Postgres infers for `$1`, `$2` and so on of one statement, read by preparing it. A refusal that
 * Postgres places in the statement is thrown as a `StatementRefusedError`.
 */
export async function inferParameterTypes(
  driver: Pick<SqlDriver, 'transaction'>,
  query: string,
  { restrictedSession, precheck }: ParameterTypesOptions
): Promise<number[]> {
  // Before anything is sent: in `PREPARE name AS a; b`, Postgres would run b.
  await requireOneStatement(query);
  // The code points from the refused place to the end of the statement, which no prefix of the statement changes.
  let fromEnd: number | undefined;
  // Read-only also sets standard_conforming_strings, so Postgres splits statements as the parser does.
  const transaction = driver.transaction(
    async (tx) => {
      const prepare = `PREPARE postgres_mcp_types AS ${query}`;
      try {
        await tx.executeResultSet(prepare);
      } catch (error) {
        // `position` counts code points from 1 in the text sent. Only an error about that text has one.
        if (error instanceof pg.DatabaseError && error.position !== undefined) {
          fromEnd = codePoints(prepare).length - Number(error.position) + 1;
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
  let rows;
  try {
    rows = await transaction;
  } catch (error) {
    // Only now, so that the driver has judged the connection by the error Postgres sent.
    if (fromEnd !== undefined && error instanceof pg.DatabaseError) {
      throw new StatementRefusedError(error, fromEnd);
    }
    throw error;
  }
  return cell.numberArray(cell.single(rows), 'parameter_types');
}
