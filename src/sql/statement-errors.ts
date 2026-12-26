import pg from 'pg';

/**
 * SQLSTATEs Postgres reports with FATAL severity. pg exposes only the localized severity, so these codes keep the
 * check working under a non-English lc_messages: connection exceptions (08), authorization (28), too many
 * connections (53300), and admin shutdown, crash shutdown and cannot-connect-now (57P01-57P03).
 */
const CONNECTION_SQLSTATE = /^(?:08|28|53300$|57P0[1-3]$)/u;

/**
 * Whether Postgres rejected the statement on a connection that stays usable: a pg.DatabaseError that is neither
 * FATAL/PANIC nor one of the connection-ending SQLSTATEs.
 */
export function isStatementError(error: unknown): error is pg.DatabaseError {
  return (
    error instanceof pg.DatabaseError &&
    error.severity !== 'FATAL' &&
    error.severity !== 'PANIC' &&
    !CONNECTION_SQLSTATE.test(error.code ?? '')
  );
}

/**
 * SQLSTATEs of a statement error that says nothing about the query: lack of resources (53), a cancel or a timeout the
 * server did not set itself (57014), a system error (58) and a lock timeout (55P03).
 */
const TRANSIENT_SQLSTATE = /^(?:53|57|58|55P03$)/u;

/** Whether Postgres rejected the statement because of what it says, so sending it again would fail the same way. */
export function isStatementRejection(error: unknown): error is pg.DatabaseError {
  return isStatementError(error) && !TRANSIENT_SQLSTATE.test(error.code ?? '');
}
