import { CellError } from '../sql/cells.ts';
import { CallRefusedError, QueryTimeoutError } from '../sql/sql-driver.ts';
import { isStatementError } from '../sql/statement-errors.ts';

/** True for a failure that belongs to one check; connection-wide failures would repeat for every check. */
export function isCheckLocalFailure(error: unknown): boolean {
  return (
    error instanceof CellError ||
    error instanceof QueryTimeoutError ||
    error instanceof CallRefusedError ||
    isStatementError(error)
  );
}
