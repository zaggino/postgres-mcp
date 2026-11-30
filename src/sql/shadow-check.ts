import * as cell from './cells.ts';
import { paramSqlToQuery } from './literal.ts';
import type { UsedNames } from './query-validator.ts';
import { validationError } from './query-validator.ts';
import type { Precheck } from './sql-driver.ts';

/*
 * The catalog checks a restricted call runs before its query: a function or operator outside `pg_catalog` that
 * shadows a name the call uses, and a function off the allowlist that attribute notation in the call could run.
 */

/** Operators Postgres looks up by name without the query naming one (simple CASE, JOIN USING, IN (subquery), DISTINCT). */
const IMPLICIT_OPERATORS = ['=', '<>', '<', '>', '<=', '>='];

/** One arm of the precheck query: its SQL, the names its `{}` array takes, and how a row it returns is worded. */
interface Arm {
  readonly sql: string;
  readonly names: ReadonlySet<string>;
  readonly refusal: (schema: string, name: string) => string;
}

/**
 * The objects of `catalog` named in the `{}` array, in a schema the session searches, that pass `where`. Every
 * operator is `pg_catalog`-qualified because it runs on the untrusted path.
 */
function armSql(
  catalog: 'pg_proc' | 'pg_operator',
  nameColumn: 'proname' | 'oprname',
  namespaceColumn: 'pronamespace' | 'oprnamespace',
  where: string
): string {
  return `SELECT n.nspname AS schema, o.${nameColumn} AS name
FROM pg_catalog.${catalog} o JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) o.${namespaceColumn}
WHERE o.${nameColumn} OPERATOR(pg_catalog.=) ANY ({}::pg_catalog.name[])
  AND n.nspname OPERATOR(pg_catalog.=) ANY (pg_catalog.current_schemas(true))
  AND ${where}`;
}

/** A shadow arm: objects outside `pg_catalog` that are not extension members (`pg_depend.deptype = 'e'`). */
function shadowArm(
  kind: 'function' | 'operator',
  catalog: 'pg_proc' | 'pg_operator',
  nameColumn: 'proname' | 'oprname',
  namespaceColumn: 'pronamespace' | 'oprnamespace',
  names: ReadonlySet<string>
): Arm {
  return {
    sql: armSql(
      catalog,
      nameColumn,
      namespaceColumn,
      `n.nspname OPERATOR(pg_catalog.<>) 'pg_catalog'
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_depend d WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.${catalog}'::pg_catalog.regclass AND d.objid OPERATOR(pg_catalog.=) o.oid AND d.deptype OPERATOR(pg_catalog.=) 'e')`
    ),
    names,
    refusal: (schema, name) =>
      `${kind} ${schema}.${name} outside pg_catalog shadows a name Postgres looks up for this query`,
  };
}

/**
 * The attribute arm: Postgres runs `x.f` and `(x).f` as `f(x)` when `x` has no column `f`, for any function on the
 * path that takes one argument, so a name off the allowlist is refused when such a function exists, in `pg_catalog`
 * or an extension too. The arity test counts parameters with defaults as optional; a VARIADIC parameter needs an
 * argument. A name that is a column of any relation passes, since the parser cannot tell which one a query means.
 */
function attributeArm(names: ReadonlySet<string>): Arm {
  return {
    sql: armSql(
      'pg_proc',
      'proname',
      'pronamespace',
      `o.prokind OPERATOR(pg_catalog.<>) 'p'
  AND o.pronargs OPERATOR(pg_catalog.>=) 1
  AND o.pronargs OPERATOR(pg_catalog.-) o.pronargdefaults OPERATOR(pg_catalog.<=) 1
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_attribute a WHERE a.attname OPERATOR(pg_catalog.=) o.proname AND NOT a.attisdropped)`
    ),
    names,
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
    shadowArm('function', 'pg_proc', 'proname', 'pronamespace', names.functions),
    shadowArm(
      'operator',
      'pg_operator',
      'oprname',
      'oprnamespace',
      new Set([...IMPLICIT_OPERATORS, ...names.operators])
    ),
    attributeArm(names.unlistedAttributes),
  ];
  // Each row carries its arm's index, so the check words it with that arm's refusal. UNION, not UNION ALL: one row
  // per name, not one per overload.
  const sql = arms.map((arm, index) => `SELECT ${index} AS arm, schema, name FROM (${arm.sql}) s`).join('\nUNION\n');
  return {
    query: paramSqlToQuery(
      sql,
      arms.map((arm) => [...arm.names])
    ),
    check: (rows) => {
      const found = rows.map((row) => {
        const arm = arms[cell.integer(row, 'arm')];
        if (arm === undefined) {
          throw new Error('The precheck returned an unknown arm');
        }
        return arm.refusal(cell.text(row, 'schema'), cell.text(row, 'name'));
      });
      if (found.length > 0) {
        throw validationError(found.join('; '));
      }
    },
  };
}
