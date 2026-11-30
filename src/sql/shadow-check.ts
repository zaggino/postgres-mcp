import * as cell from './cells.ts';
import { literal } from './literal.ts';
import type { UsedNames } from './query-validator.ts';
import { validationError } from './query-validator.ts';
import type { Precheck } from './sql-driver.ts';
import { CallRefusedError } from './sql-driver.ts';

/*
 * The catalog checks a restricted call runs before its query: a function or operator outside `pg_catalog` that
 * shadows a name the call uses, and a function off the allowlist that attribute notation in the call could run.
 */

/** Operators Postgres looks up by name without the query naming one (simple CASE, JOIN USING, IN (subquery), DISTINCT). */
const IMPLICIT_OPERATORS = ['=', '<>', '<', '>', '<=', '>='];

const CATALOGS = {
  function: { table: 'pg_proc', name: 'proname', namespace: 'pronamespace' },
  operator: { table: 'pg_operator', name: 'oprname', namespace: 'oprnamespace' },
} as const;

type Kind = keyof typeof CATALOGS;

/**
 * Which functions attribute notation could call: Postgres runs `x.f` and `(x).f` as `f(x)` when `x` has no column
 * `f`, for any function on the path that takes one argument. Parameters with defaults count as optional; a VARIADIC
 * parameter needs an argument. It reads `pg_proc` as `o`. Exported so the test of the column exemption asks about
 * the same functions.
 */
export const ONE_ARGUMENT_FUNCTION = `o.prokind OPERATOR(pg_catalog.<>) 'p'
  AND o.pronargs OPERATOR(pg_catalog.>=) 1
  AND o.pronargs OPERATOR(pg_catalog.-) o.pronargdefaults OPERATOR(pg_catalog.<=) 1`;

/** One arm of the precheck query and how a row it returns is worded. */
interface Arm {
  readonly sql: string;
  readonly refusal: (schema: string, name: string) => string;
}

/**
 * The objects of `kind` with one of `names`, in a schema the session searches, that pass `where`. Every operator is
 * `pg_catalog`-qualified because it runs on the untrusted path. `current_schemas(true)` includes the implicit
 * `pg_catalog` the attribute arm needs; the session's `pg_temp` comes with it, where Postgres never looks up a
 * function or operator, so a match there can only refuse a call it did not have to.
 */
function armSql(kind: Kind, names: ReadonlySet<string>, where: string): string {
  const catalog = CATALOGS[kind];
  return `SELECT n.nspname AS schema, o.${catalog.name} AS name
FROM pg_catalog.${catalog.table} o JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) o.${catalog.namespace}
WHERE o.${catalog.name} OPERATOR(pg_catalog.=) ANY (${literal([...names])}::pg_catalog.name[])
  AND n.nspname OPERATOR(pg_catalog.=) ANY (pg_catalog.current_schemas(true))
  AND ${where}`;
}

/** A shadow arm: objects outside `pg_catalog` that are not extension members (`pg_depend.deptype = 'e'`). */
function shadowArm(kind: Kind, names: ReadonlySet<string>): Arm {
  return {
    sql: armSql(
      kind,
      names,
      `n.nspname OPERATOR(pg_catalog.<>) 'pg_catalog'
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_depend d WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.${CATALOGS[kind].table}'::pg_catalog.regclass AND d.objid OPERATOR(pg_catalog.=) o.oid AND d.deptype OPERATOR(pg_catalog.=) 'e')`
    ),
    refusal: (schema, name) =>
      `${kind} ${schema}.${name} outside pg_catalog shadows a name Postgres looks up for this query`,
  };
}

/**
 * The attribute arm: a name off the allowlist is refused when a function attribute notation could call has it, in
 * `pg_catalog` or an extension too. A name that is a column of a permanent or unlogged relation passes, since the
 * parser cannot tell which one a query means; temporary tables do not count, since any role with TEMP (PUBLIC by
 * default) could create one in another session.
 */
function attributeArm(names: ReadonlySet<string>): Arm {
  return {
    sql: armSql(
      'function',
      names,
      `${ONE_ARGUMENT_FUNCTION}
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid OPERATOR(pg_catalog.=) a.attrelid WHERE a.attname OPERATOR(pg_catalog.=) o.proname AND NOT a.attisdropped AND c.relpersistence OPERATOR(pg_catalog.<>) 't')`
    ),
    refusal: (schema, name) =>
      `attribute ${name} could call function ${schema}.${name}, which is not allowed (no column has that name)`,
  };
}

/**
 * The precheck that refuses a call when a function or operator outside `pg_catalog` shares a name with one the call
 * uses, in a schema the session searches, so the server would run it in place of the catalog's; or when an attribute
 * name of the call could run a function that is not on the allowlist.
 */
export function shadowPrecheck(names: UsedNames): Precheck {
  const arms: readonly Arm[] = [
    shadowArm('function', names.functions),
    shadowArm('operator', new Set([...IMPLICIT_OPERATORS, ...names.operators])),
    attributeArm(names.unlistedAttributes),
  ];
  // Each row carries its arm's index, so the check words it with that arm's refusal. UNION, not UNION ALL: one row
  // per name, not one per overload.
  return {
    query: arms.map((arm, index) => `SELECT ${index} AS arm, schema, name FROM (${arm.sql}) s`).join('\nUNION\n'),
    check: (rows) => {
      const found = rows.map((row) => {
        const arm = arms[cell.integer(row, 'arm')];
        if (arm === undefined) {
          throw new CallRefusedError('The precheck returned an unknown arm');
        }
        return arm.refusal(cell.text(row, 'schema'), cell.text(row, 'name'));
      });
      if (found.length > 0) {
        throw validationError(found.join('; '));
      }
    },
  };
}
