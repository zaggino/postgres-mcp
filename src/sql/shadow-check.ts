import * as cell from './cells.ts';
import { paramSqlToQuery } from './literal.ts';
import type { UsedNames } from './query-validator.ts';
import { validationError } from './query-validator.ts';
import type { Precheck, Row } from './sql-driver.ts';

/** Operators Postgres looks up by name without the query naming one (simple CASE, JOIN USING, IN (subquery), DISTINCT). */
const IMPLICIT_OPERATORS = ['=', '<>', '<', '>', '<=', '>='];

/**
 * One arm of the shadow query: the objects of `catalog` named in the `{}` array that live outside `pg_catalog`, in a
 * schema the session searches. Every operator is `pg_catalog`-qualified because it runs on the untrusted path.
 * Extension members (`pg_depend.deptype = 'e'`) are trusted.
 */
function shadowArm(
  kind: 'function' | 'operator',
  catalog: 'pg_proc' | 'pg_operator',
  nameColumn: 'proname' | 'oprname',
  namespaceColumn: 'pronamespace' | 'oprnamespace'
): string {
  return `SELECT '${kind}' AS kind, n.nspname AS schema, o.${nameColumn} AS name
FROM pg_catalog.${catalog} o JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) o.${namespaceColumn}
WHERE o.${nameColumn} OPERATOR(pg_catalog.=) ANY ({}::pg_catalog.name[])
  AND n.nspname OPERATOR(pg_catalog.<>) 'pg_catalog'
  AND n.nspname OPERATOR(pg_catalog.=) ANY (pg_catalog.current_schemas(false))
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_depend d WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.${catalog}'::pg_catalog.regclass AND d.objid OPERATOR(pg_catalog.=) o.oid AND d.deptype OPERATOR(pg_catalog.=) 'e')`;
}

/**
 * The arm for attribute notation: Postgres runs `x.f` and `(x).f` as `f(x)` when `x` has no column `f`, for any
 * function on the path that takes one argument, so a name off the allowlist is refused when such a function exists,
 * in `pg_catalog` or an extension too. The arity test over-approximates (defaults and VARIADIC count as optional).
 * A name that is a column or composite attribute anywhere passes, since the parser cannot tell which one a query
 * means; creating such a column needs DDL rights, which restricted mode already trusts.
 */
const ATTRIBUTE_ARM = `SELECT 'attribute' AS kind, n.nspname AS schema, o.proname AS name
FROM pg_catalog.pg_proc o JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) o.pronamespace
WHERE o.proname OPERATOR(pg_catalog.=) ANY ({}::pg_catalog.name[])
  AND o.prokind OPERATOR(pg_catalog.<>) 'p'
  AND o.pronargs OPERATOR(pg_catalog.>=) 1
  AND o.pronargs OPERATOR(pg_catalog.-) o.pronargdefaults OPERATOR(pg_catalog.<=) 1
  AND n.nspname OPERATOR(pg_catalog.=) ANY (pg_catalog.current_schemas(true))
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_attribute a WHERE a.attname OPERATOR(pg_catalog.=) o.proname AND NOT a.attisdropped)`;

// UNION, not UNION ALL: one row per name, not one per overload.
const SHADOW_QUERY = [
  shadowArm('function', 'pg_proc', 'proname', 'pronamespace'),
  shadowArm('operator', 'pg_operator', 'oprname', 'oprnamespace'),
  ATTRIBUTE_ARM,
].join('\nUNION\n');

function refusal(row: Row): string {
  const kind = cell.text(row, 'kind');
  const qualified = `${cell.text(row, 'schema')}.${cell.text(row, 'name')}`;
  return kind === 'attribute'
    ? `attribute ${cell.text(row, 'name')} could call function ${qualified}, which is not allowed`
    : `${kind} ${qualified} outside pg_catalog shadows a name Postgres looks up for this query`;
}

/**
 * The precheck that refuses a call when a function or operator outside `pg_catalog` shares a name with one the call
 * uses, in a schema the session searches, so the server would run it in place of the catalog's; or when an attribute
 * name of the call could run a function that is not on the allowlist.
 */
export function shadowPrecheck(names: UsedNames): Precheck {
  const operators = new Set([...IMPLICIT_OPERATORS, ...names.operators]);
  return {
    query: paramSqlToQuery(SHADOW_QUERY, [[...names.functions], [...operators], [...names.attributes]]),
    check: (rows) => {
      if (rows.length > 0) {
        throw validationError(rows.map(refusal).join('; '));
      }
    },
  };
}
