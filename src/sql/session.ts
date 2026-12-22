import { errorMessage } from '../errors.ts';
import { log } from '../log.ts';
import * as cell from './cells.ts';
import { identifier } from './literal.ts';
import type { ClientLike } from './sql-driver.ts';

/**
 * Puts `pg_catalog` first on the current `search_path` unless it already is, keeping the rest; handles an empty path.
 * Every function and operator in it is qualified with `pg_catalog`, because it runs while the unsafe path is still in
 * effect: an unqualified `set_config` could resolve to a same-signature function earlier on that path.
 */
const PG_CATALOG_FIRST =
  "SELECT pg_catalog.set_config('search_path', CASE WHEN pg_catalog.current_setting('search_path') OPERATOR(pg_catalog.=) '' THEN 'pg_catalog' ELSE 'pg_catalog, ' OPERATOR(pg_catalog.||) pg_catalog.current_setting('search_path') END, false) WHERE pg_catalog.btrim(pg_catalog.split_part(pg_catalog.current_setting('search_path'), ',', 1)) OPERATOR(pg_catalog.<>) 'pg_catalog'";

/** What decides the session settings of a call. */
export interface SessionOptions {
  statementTimeoutSeconds: number;
  restrictedSession: boolean;
  readOnly: boolean;
}

/**
 * The session settings a call applies, in order, sent before BEGIN in their own message.
 *
 * Before BEGIN so they are session-level: SET LOCAL ends with the transaction, so unrestricted SQL such as
 * `COMMIT; SELECT pg_sleep(100)` escaped the limit, and a SET inside the transaction reverts with its ROLLBACK. In
 * their own message because Postgres lexes a whole message before running any of it.
 *
 * A read-only call reads string literals as the parser does (`standard_conforming_strings`), so that SQL the parser
 * counts as one statement is one to Postgres too: a second one could end the READ ONLY transaction.
 *
 * The search_path statement has no backslashes because the whole message is lexed before any SET in it runs; it is
 * idempotent, so a pooled connection's path never grows.
 *
 * The session reset discards them after each call, and every call applies them again.
 */
export function sessionSettings({ statementTimeoutSeconds, restrictedSession, readOnly }: SessionOptions): string[] {
  return [
    ...(statementTimeoutSeconds > 0 ? [`SET statement_timeout = ${statementTimeoutSeconds * 1000}`] : []),
    ...(restrictedSession || readOnly ? ['SET standard_conforming_strings = on'] : []),
    ...(restrictedSession ? [PG_CATALOG_FIRST] : []),
  ];
}

/** Sent alone: DISCARD ALL cannot run inside the implicit transaction of a multi-statement message. */
export const DISCARD_ALL = 'DISCARD ALL';

/**
 * The hypopg functions that undo its session state, as the extension's own members (`pg_depend`), so a same-named
 * function planted in its schema is never called. Returns no rows when hypopg is not installed, and skips functions the
 * role cannot call, which then cannot have created that state either.
 */
export const HYPOPG_RESET_FUNCTIONS = [
  'SELECT n.nspname, p.proname FROM pg_catalog.pg_proc p',
  'JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) p.pronamespace',
  "JOIN pg_catalog.pg_depend d ON d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_proc'::pg_catalog.regclass",
  "AND d.objid OPERATOR(pg_catalog.=) p.oid AND d.deptype OPERATOR(pg_catalog.=) 'e'",
  'JOIN pg_catalog.pg_extension e ON e.oid OPERATOR(pg_catalog.=) d.refobjid',
  "WHERE e.extname OPERATOR(pg_catalog.=) 'hypopg' AND p.pronargs OPERATOR(pg_catalog.=) 0",
  "AND p.proname OPERATOR(pg_catalog.=) ANY ('{hypopg_reset,hypopg_unhide_all_indexes}'::pg_catalog.name[])",
  "AND pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND pg_catalog.has_function_privilege(p.oid, 'EXECUTE')",
  'ORDER BY p.proname',
].join(' ');

/**
 * Undoes everything a call can leave in its session; false if a step failed, so the connection must be closed.
 *
 * DISCARD ALL comes first, so a role or search_path the call set is gone before anything else runs. It undoes
 * settings (role and search_path included), temporary tables, prepared statements, LISTEN, advisory locks and cursors.
 * Then hypopg's hypothetical indexes are dropped and hidden indexes unhidden by calling only the extension's own
 * functions, schema-qualified; nothing is sent when hypopg is not installed.
 *
 * Not cancelled with the call, and after DISCARD ALL it runs under the server's default statement_timeout, so its
 * statements must be catalog-only and instant.
 */
export async function resetSession(client: ClientLike): Promise<boolean> {
  try {
    await client.query(DISCARD_ALL);
    const lookup = (await client.query(HYPOPG_RESET_FUNCTIONS)).at(-1);
    if (!lookup) {
      throw new Error('The hypopg lookup returned no result');
    }
    if (lookup.rows.length > 0) {
      const calls = lookup.rows.map(
        (row) => `SELECT ${identifier(cell.text(row, 'nspname'), cell.text(row, 'proname')).toSql()}()`
      );
      await client.query(calls.join('; '));
    }
    return true;
  } catch (error) {
    log('ERROR', `Error resetting the session, closing the connection: ${errorMessage(error)}`);
    return false;
  }
}
