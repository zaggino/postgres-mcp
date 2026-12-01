import * as cell from './cells.ts';
import { literal } from './literal.ts';
import type { UsedNames } from './query-validator.ts';
import { validationError } from './query-validator.ts';
import type { Precheck } from './sql-driver.ts';
import { CallRefusedError } from './sql-driver.ts';

/*
 * The catalog checks a restricted call runs before its query: a function or operator outside `pg_catalog` that
 * shadows a name the call uses, a function off the allowlist that attribute notation in the call could run, a cast
 * the call names that would run code no trusted owner owns, and a cast that would run it unseen.
 */

/** Operators Postgres looks up by name without the query naming one (simple CASE, JOIN USING, IN (subquery), DISTINCT). */
const IMPLICIT_OPERATORS = ['=', '<>', '<', '>', '<=', '>='];

const CATALOGS = {
  function: { table: 'pg_proc', name: 'proname', namespace: 'pronamespace', owner: 'proowner' },
  operator: { table: 'pg_operator', name: 'oprname', namespace: 'oprnamespace', owner: 'oprowner' },
} as const;

/**
 * Whether the object whose owner OID `owner` is was installed by a trusted owner: a role in the precheck's
 * `trusted_owner` CTE (`trustedOwnerCte`). Restricted mode trusts code a superuser installed (the members of a trusted
 * extension are owned by the bootstrap superuser too) and nothing a lesser role could plant. EXISTS, not IN, which
 * would look up `=` on the search path.
 */
function trustedSql(owner: string): string {
  return `EXISTS (SELECT FROM trusted_owner t WHERE t.oid OPERATOR(pg_catalog.=) ${owner})`;
}

/**
 * The roles the precheck trusts: superusers, and every direct or indirect member (`pg_has_role` MEMBER, which ignores
 * INHERIT) of a role in `trustedRoles`. `pg_roles`, because `pg_authid` is not readable without superuser rights; a
 * listed role that does not exist matches nothing. A CTE name wins over any relation on the search path.
 */
function trustedOwnerCte(trustedRoles: readonly string[]): string {
  return `trusted_owner(oid) AS (
  SELECT r.oid FROM pg_catalog.pg_roles r
  WHERE r.rolsuper OR EXISTS (SELECT FROM pg_catalog.pg_roles g
    WHERE g.rolname OPERATOR(pg_catalog.=) ANY (${literal([...trustedRoles])}::pg_catalog.name[])
      AND pg_catalog.pg_has_role(r.oid, g.oid, 'MEMBER'))
)`;
}

/** How a refusal names the owners restricted mode trusts. */
const TRUSTED_OWNERS = 'a superuser or trusted role (--trusted-roles)';

type Kind = keyof typeof CATALOGS;

/**
 * Which functions attribute notation could call: Postgres runs `x.f` and `(x).f` as `f(x)` when `x` has no column
 * `f`, for any function on the path that takes one argument. Parameters with defaults count as optional; a VARIADIC
 * parameter needs an argument. It reads `pg_proc` as `o`. Exported so the test that stock catalog columns pass asks
 * about the same functions.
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

/**
 * A shadow arm: objects outside `pg_catalog` other than extension members (`pg_depend.deptype = 'e'`) a trusted owner
 * owns.
 * Membership alone is not enough: the role that created a trusted extension owns it and can add its own function to
 * it with `ALTER EXTENSION ... ADD`.
 */
function shadowArm(kind: Kind, names: ReadonlySet<string>): Arm {
  const catalog = CATALOGS[kind];
  return {
    sql: armSql(
      kind,
      names,
      `n.nspname OPERATOR(pg_catalog.<>) 'pg_catalog'
  AND NOT (EXISTS (SELECT FROM pg_catalog.pg_depend d WHERE d.classid OPERATOR(pg_catalog.=) 'pg_catalog.${catalog.table}'::pg_catalog.regclass AND d.objid OPERATOR(pg_catalog.=) o.oid AND d.deptype OPERATOR(pg_catalog.=) 'e')
    AND ${trustedSql(`o.${catalog.owner}`)})`
    ),
    refusal: (schema, name) =>
      `${kind} ${schema}.${name} outside pg_catalog shadows a name Postgres looks up for this query, and is not an extension member ${TRUSTED_OWNERS} owns`,
  };
}

/**
 * The attribute arm: a name off the allowlist is refused when a function attribute notation could call has it, in
 * `pg_catalog` or an extension too. A column of that name does not exempt it: Postgres reads `q.f` as a column only
 * when `q` is a row that has one, and as `f(q)` when `q` is a scalar (a function in FROM, or `(expr).f`), which the
 * parse tree cannot tell apart. An unqualified column name is never a call, so the walk records only the last name of
 * a qualified one (`QueryValidator`).
 */
function attributeArm(names: ReadonlySet<string>): Arm {
  return {
    sql: armSql('function', names, ONE_ARGUMENT_FUNCTION),
    refusal: (schema, name) =>
      `attribute ${name} could call function ${schema}.${name}, which is not allowed; to read a column of that name, write it without a qualifier`,
  };
}

/**
 * The type arm: a name the call could cast to is refused when a type of that name on the path, or its array type (the
 * parse tree keeps `t[]` as the name `t`), reaches a type whose cast runs code no trusted owner owns: a domain with
 * a CHECK constraint, or the target of a cast function. As with the attribute arm, a qualified column reference named
 * like such a type is refused too, since the parse tree cannot tell it from `(x).t`. A type reaches its domain base,
 * array element, composite attributes, range subtype and a multirange's range, since a cast to it runs their input or
 * checks too. Every type of the name is checked, not only the one resolution picks, and a reached type's cast
 * functions count although the input of a composite does not call them: both err toward refusal.
 */
function typeArm(names: ReadonlySet<string>): Arm {
  return {
    sql: `WITH RECURSIVE reach(root, oid) AS (
  SELECT x.oid, x.oid FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) t.typnamespace
  CROSS JOIN LATERAL (VALUES (t.oid), (t.typarray)) x(oid)
  WHERE t.typname OPERATOR(pg_catalog.=) ANY (${literal([...names])}::pg_catalog.name[])
    AND n.nspname OPERATOR(pg_catalog.=) ANY (pg_catalog.current_schemas(true))
    AND x.oid OPERATOR(pg_catalog.<>) 0
  UNION
  SELECT r.root, c.child FROM reach r JOIN pg_catalog.pg_type t ON t.oid OPERATOR(pg_catalog.=) r.oid
  CROSS JOIN LATERAL (
    SELECT t.typbasetype WHERE t.typbasetype OPERATOR(pg_catalog.<>) 0
    UNION ALL SELECT t.typelem WHERE t.typelem OPERATOR(pg_catalog.<>) 0
    UNION ALL SELECT a.atttypid FROM pg_catalog.pg_attribute a
      WHERE a.attrelid OPERATOR(pg_catalog.=) t.typrelid AND a.attnum OPERATOR(pg_catalog.>) 0 AND NOT a.attisdropped
    UNION ALL SELECT g.rngsubtype FROM pg_catalog.pg_range g WHERE g.rngtypid OPERATOR(pg_catalog.=) t.oid
    UNION ALL SELECT g.rngtypid FROM pg_catalog.pg_range g WHERE g.rngmultitypid OPERATOR(pg_catalog.=) t.oid
  ) c(child)
)
SELECT n.nspname AS schema, t.typname AS name
FROM reach r
JOIN pg_catalog.pg_type t ON t.oid OPERATOR(pg_catalog.=) r.root
JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) t.typnamespace
WHERE EXISTS (
    SELECT FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_type d ON d.oid OPERATOR(pg_catalog.=) k.contypid
    WHERE k.contypid OPERATOR(pg_catalog.=) r.oid AND k.contype OPERATOR(pg_catalog.=) 'c' AND NOT ${trustedSql('d.typowner')})
  OR EXISTS (
    SELECT FROM pg_catalog.pg_cast c JOIN pg_catalog.pg_proc p ON p.oid OPERATOR(pg_catalog.=) c.castfunc
    WHERE c.casttarget OPERATOR(pg_catalog.=) r.oid AND NOT ${trustedSql('p.proowner')})`,
    refusal: (schema, name) =>
      `casting to type ${schema}.${name} could run a domain CHECK or cast function that is not owned by ${TRUSTED_OWNERS}, which restricted mode does not allow; to read a column of that name, write it without a qualifier`,
  };
}

/**
 * The unseen cast arm: an implicit or assignment cast runs with no cast in the SQL, and so does a cast to `json`
 * (OID 114) or `jsonb` (3802), which `to_json`, `row_to_json`, `json_agg` and the other JSON builders call for a value
 * whose type has one. The query cannot show when one runs, so every call is refused while a cast function no trusted
 * owner owns can run that way.
 */
const UNSEEN_CAST_ARM: Arm = {
  sql: `SELECT n.nspname AS schema, p.proname AS name
FROM pg_catalog.pg_cast c
JOIN pg_catalog.pg_proc p ON p.oid OPERATOR(pg_catalog.=) c.castfunc
JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) p.pronamespace
WHERE (c.castcontext OPERATOR(pg_catalog.<>) 'e' OR c.casttarget OPERATOR(pg_catalog.=) ANY ('{114,3802}'::pg_catalog.oid[]))
  AND NOT ${trustedSql('p.proowner')}`,
  refusal: (schema, name) =>
    `cast function ${schema}.${name} can run with no cast in the SQL (implicitly, or converting to JSON) and is not owned by ${TRUSTED_OWNERS}; restricted mode refuses every call while it exists`,
};

/**
 * The precheck that refuses a call when a function or operator outside `pg_catalog` shares a name with one the call
 * uses, in a schema the session searches, so the server would run it in place of the catalog's; when an attribute
 * name of the call could run a function that is not on the allowlist; when a cast the call names could run code no
 * trusted owner owns; or while such code can run with no cast in the SQL. A trusted owner is a superuser or a member
 * of one of `trustedRoles`.
 */
export function shadowPrecheck(names: UsedNames, trustedRoles: readonly string[]): Precheck {
  const arms: readonly Arm[] = [
    shadowArm('function', names.functions),
    shadowArm('operator', new Set([...IMPLICIT_OPERATORS, ...names.operators])),
    attributeArm(names.unlistedAttributes),
    typeArm(names.types),
    UNSEEN_CAST_ARM,
  ];
  // Each row carries its arm's index, so the check words it with that arm's refusal. UNION, not UNION ALL: one row
  // per name, not one per overload.
  return {
    query: `WITH ${trustedOwnerCte(trustedRoles)}
${arms.map((arm, index) => `SELECT ${index} AS arm, schema, name FROM (${arm.sql}) s`).join('\nUNION\n')}`,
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
