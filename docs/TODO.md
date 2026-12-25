# TODO

Follow-ups for this repository. Each entry is a heading of the form `## YYYY-MM-DD · <Critical|Major|Minor> · <Type> · <title>` followed by a short body: what happens, where in `src/`, and why it matters. An entry whose fix requires a breaking change starts its body with `_BREAKING CHANGE REQUIRED_`. The file is append-only, oldest entries first; delete an entry once it is resolved.

## 2026-11-26 · Minor · Docs · `AGENTS.md` lacks two rules that `zaggino/lazy-pg-mcp` has

Its agent instructions require the file itself to be updated in the same change that makes a statement in it wrong, and a lesson to be recorded for any non-obvious pitfall, not only after a correction from the user. Its tests follow "one test file per behaviour". Decide which of these to adopt in `AGENTS.md`.

## 2026-11-26 · Minor · Tooling · `promise-function-async` and `strict-boolean-expressions` are switched off

`oxlint.config.ts` switches off `typescript/promise-function-async` (50 findings) and `typescript/strict-boolean-expressions` (40) because some of their fixes change behaviour.

Of the `promise-function-async` findings, 24 are in `tests/`, and most of the rest are one-line delegations or the tool callbacks in `src/server.ts`, which can be marked `async` mechanically. About ten need judgement, because marking them `async` turns a synchronous throw into a rejection: `SafeSqlDriver.executeParamQuery` (`src/sql/safe-sql.ts`), `poolConnect` (`src/sql/sql-driver.ts`), and the methods with default parameters in `src/database-health/buffer-health-calc.ts`.

Replacing a truthiness check on a nullable string or boolean changes which values pass, for example `""`.

Go through the findings, keep the current behaviour unless a change is intended, and switch the rules back on.

## 2026-11-26 · Minor · Feature · Server discovery needs a URL-form server URI

Discovery of the databases on a config `servers` entry builds each database URI by replacing the path of the server URL (`#discoverSource` in `src/database-registry.ts`), so the server `uri` must be a `postgres://` or `postgresql://` URL. Key/value DSNs and `dbname=` query parameters are not supported and are reported as an error for that server. Support them by rewriting the `dbname` of a DSN or query string.

## 2026-11-26 · Minor · Refactor · `SqlExecutor.pool` exists only to key per-pool caches

`getPostgresVersion` in `src/sql/extension-utils.ts` and the array-type cache in `src/sql/array-types.ts` key their caches by `poolCacheKey` (`executor.pool ?? executor`, `src/sql/sql-driver.ts`), because `DatabaseRegistry.use` builds a new driver on every call; that put an optional `pool` member on `SqlExecutor` with pass-through getters on `SafeSqlDriver` and `SqlDriver`, and the key of an `engineUrl` driver changes between the read and the write. Each call's driver now carries that call's abort signal, so one driver per connection no longer works. Key the cache by the `DbConnPool` (or `IdlePool`) the driver was built on, and remove `pool` from the interface.

## 2026-11-27 · Minor · Refactor · Split `src/sql/sql-driver.ts`

`src/sql/sql-driver.ts` is about 880 lines and holds six concerns: password masking (`obfuscatePassword`, `maskError`), the error classes and their classifier, the pg adapter with the CancelRequest wire protocol (`pgPool`, `sendCancelRequest`, `poolConfig`, the pool constants), the per-call transaction runner (`executeWithClient`), `DbConnPool` and `SqlDriver`. `src/sql/connection-queue.ts` also imports its types from it while it imports `queuedPool` back. Move `PoolLike`/`ClientLike` and the pg adapter into `src/sql/pg-pool.ts` and the masking into its own module.

## 2026-11-27 · Minor · Docs · Code comments cite upstream as the reason for behaviour

About 11 lines in `src/` and 5 in `tests/` that mention upstream or Python, and two reasons in `oxlint.config.ts`, give upstream as the reason for a behaviour: inline lint-disable reasons ("as upstream does"), doc comments, and test names such as "lists the eleven tools in upstream order". Since upstream is no longer a specification (`AGENTS.md`, "Upstream is a reference"), they read as constraints that no longer exist. Sweep them in one change: reword each one to give the real reason, or turn it into a TODO entry where the behaviour itself should change.

## 2026-11-28 · Minor · Refactor · `SqlExecutor` carries parameters only `SafeSqlDriver` uses

`executeResultSet(query, params?, options?)` is part of the public seam, but only `SafeSqlDriver` passes `params` to its inner driver. `options` (`QueryOptions`, also on `executeTable`) has one public user, `execute_sql`, which passes `autocommit` to `executeTable`: only `SafeSqlDriver` passes `restrictedSession`, `readOnly` and `precheck`, and `SafeSqlDriver` ignores any it is given. Type `SafeSqlDriver`'s inner driver as the concrete driver contract and shrink the public seam to `executeResultSet(query)` and `executeTable(query, { autocommit })`. Also move the static `SafeSqlDriver.executeParamQuery`, which works on any executor, to a free function next to `queryRows`. The shrunk seam must still let `SafeSqlDriver` force a READ ONLY transaction.

## 2026-11-28 · Minor · Refactor · The driver has two row paths

`ClientLike` has `query` (object rows) and `queryArrays` (array rows, `execute_sql` only), with `QueryResultLike`/`ArrayResultLike` and a fake pool that tells the shapes apart (`tests/support/fake-pool.ts`). Make pg array row mode the only wire representation: `executeTable` becomes the one primitive and `executeResultSet` builds object rows from it (last duplicate wins, as pg does), which removes `queryArrays`, `QueryResultLike` and the shape sniffing in the fake pool. Not tagged breaking.

## 2026-11-30 · Minor · Security · DDL between the shadow check and the query is not seen

The precheck (`shadowPrecheck` in `src/sql/shadow-check.ts`, run by `executeWithClient` and `ClientExecutor` in `src/sql/sql-driver.ts`) reads the catalogs before the query in the same transaction, but catalog lookups for name resolution use the latest committed state, not the transaction snapshot, so a function or operator committed in between is resolved without being checked. The window is narrow and needs concurrent DDL rights.

## 2026-11-30 · Minor · Performance · Postgres runs the shadow precheck for every restricted statement

`SafeSqlDriver` in `src/sql/safe-sql.ts` sends `shadowPrecheck` (`src/sql/shadow-check.ts`) with every restricted statement, including each internal query of the health checks and every `EXPLAIN` the index advisor sends. It shares the message of `BEGIN`, so it adds no round trip, except for each query a `transaction` body sends through its `SafeQueryExecutor`, which includes the query of `execute_sql` (`executeSql` in `src/tools/sql.ts`), but Postgres plans and runs it each time. That time has not been measured. The operator list always holds the implicit comparison set, and the unseen-cast, domain CHECK and range arms take no names, so they never skip; the type arm is a recursive query over `pg_type`, and the `trusted_owner` CTE calls `pg_has_role` once per role. Remembering cleared names across the statements of a tool call is not an option: it would give a role that can create functions time to plant one during the call. Measure the check on a large catalog first, then make its arms cheaper if it matters.

## 2026-11-30 · Minor · Security · Allowlisted function names reach superuser-owned extension overloads

The function allowlist in `src/sql/allowlists.ts` is checked by name, and the shadow arm of `shadowPrecheck` (`src/sql/shadow-check.ts`) exempts extension members a superuser or trusted role (`--trusted-roles`) owns, so an installed extension's function that shares a name with an allowlisted one (`name`, `oid`, `path` and `timezone` are generic examples) is callable, by call syntax or attribute notation, whatever it does. A lesser role can no longer plant one this way, but an extension a superuser or trusted role installed can ship one. No stock contrib extension is known to ship such a function. Option: refuse a non-`pg_catalog` overload of an allowlisted name unless its extension is on a list.

## 2026-12-01 · Minor · Refactor · The restricted-mode type arm could become a name-independent cast arm

Since domain CHECKs moved to a name-independent arm, `typeArm` in `src/sql/shadow-check.ts` only refuses a named type that reaches the target of a cast function no trusted owner owns, and needs a recursive `pg_type` query, `UsedNames.types` and `#recordCallable` in `src/sql/query-validator.ts`, and refuses a qualified column named like such a type. Dropping the context and JSON filter from the unseen-cast arm, so that every call is refused while any cast function no trusted owner owns exists, refuses a strict superset and would delete all of that, but refuses every call in a database with an untrusted explicit cast instead of only the calls that name its type. Decide whether that trade is worth it.

## 2026-12-21 · Minor · Feature · Statements newer than the parser always run in a transaction

`standaloneStatement` (`src/sql/standalone.ts`) treats SQL that `libpg-query` 18 cannot parse as an ordinary statement, so one that PostgreSQL 19 added and refuses inside a transaction, such as `REPACK`, fails in unrestricted `execute_sql`. Add its node type once the parser knows it. For the same reason `explain_query` refuses a query with PostgreSQL 19-only syntax (`requireOneStatement` in `src/sql/one-statement.ts`), which a parser upgrade alone fixes. `endsTransaction` (`src/sql/standalone.ts`) does not see a `COMMIT` in SQL the parser cannot read either, so when the array-type lookup then fails, `execute_sql` says that the statement was rolled back although the work before the `COMMIT` remains.

## 2026-12-22 · Minor · Refactor · A column's type is modelled in two ways

The parse-tree side describes a type as `SqlType` (`src/sql/expressions.ts`: a name and `isArray`), and `ColumnProfile` (`src/sql/column-profile.ts`) as `typeName` (`_int4` for an array) with a nullable `elementType`. `catalogTypeName` in `src/sql/pg-types.ts` only converts between them for `accepts` in `src/sql/param-values.ts`, which also derives "is an array" from `elementType` in several places. Give the profile one `type: SqlType` and delete the conversion.

## 2026-12-22 · Minor · Tests · The parameter binder's integration tests sit in the advisor's file

Three tests in `tests/integration/dta-calc.test.ts` are about `SqlBindParams` (`src/sql/bind-params.ts`), and the file has more than 1,500 lines. Move them into `tests/integration/bind-params.test.ts`.

## 2026-12-22 · Minor · Refactor · A type on its own is read as a column with no statistics

`PROFILE_QUERY` in `src/sql/column-profile.ts` takes either a type oid or a column, by which of its placeholders are NULL, and `ColumnProfiles.ofType` returns a `ColumnProfile` whose statistics are always null. Split it: add `atttypid` to the columns `src/sql/catalog-columns.ts` reads, look a type up by oid alone as a `TypeProfile`, and make `ColumnProfile` that plus the `pg_stats` row. The compiler then shows that no statistics reach the value of an inferred type. It costs one more cached query per distinct type.

## 2026-12-22 · Minor · Bug · Rare mixed or repeated expressions still leave untyped parameters guessed

`inferTypes` (`src/sql/type-inference.ts`) finds no common stand-in when one query adds unknowns to a number column, a date and an interval (`max(n) + $1`, `max(day) + $2`, `age(x) + $3`), since a date refuses NULL, an interval refuses a number and a number refuses an interval. `repeatedParameters` (`src/sql/repeated-expressions.ts`) does not link these copies, so Postgres rejects the statement and the parameters are guessed:

- A copy with an unqualified outer column, inside a subquery whose FROM may have outputs the syntax does not name: a star, a function, a table with column aliases, a CTE with SEARCH or CYCLE, or an output such as an unnamed CASE.
- A copy with a reference to a whole outer row, inside a subquery.
- An outer `s.created` inside a subquery that reads `(s JOIN u ON true) AS j`. The alias `j` hides the inner `s` everywhere but in the join's own ON clause, and `itemNamed` (`src/sql/query-scope.ts`) finds it all the same. The fix needs a level of its own for the ON clause, which `ColumnWalk.select` walks at the level of the whole query.

## 2026-12-22 · Minor · Refactor · The advisor's plan fields are declared nullable but never null

_BREAKING CHANGE REQUIRED_

`before_explain_plan`, `after_explain_plan` and `explain_plan_diff` in `src/index/advisor-result.ts` are always strings, because an unreadable plan fails the call, but the output schema declares them nullable. Drop `.nullable()`. Clients cache the schema, so narrowing the type breaks it.

## 2026-12-25 · Minor · Feature · The advisor's costs leave out index upkeep on writes

EXPLAIN of a write does not cost the maintenance of its indexes, so the advisor can recommend an index whose upkeep on a write-heavy table costs more than it saves (`evaluateConfigurationCost` in `src/index/index-opt-base.ts`).

## 2026-12-25 · Minor · Bug · `explain_query` misses a replacing rule behind a view or in a WITH clause

`isReplacedByRule` in `src/explain/explain-plan.ts` looks only at the rules of the table or view the statement names. A `DO INSTEAD` rule also fires on the base table of an auto-updatable view, and on a write inside a WITH clause. The plan of the rule's action is then shown without the note that it belongs to another statement. For a view, find the base table from the definition of the view, since `pg_depend` also lists the tables its WHERE clause reads.

## 2026-12-25 · Minor · Bug · The note on a replaced statement ignores `session_replication_role`

`REPLACING_RULES_QUERY` in `src/explain/explain-plan.ts` counts a rule as firing when `ev_enabled` is `O` or `A`, which is right for a session in the `origin` or `local` role. Where a role or database sets `session_replication_role` to `replica`, Postgres skips `O` rules and fires `R` rules, so `explain_query` can add the note to the plan of the statement itself, or leave it out for a replaced one. Read `current_setting('session_replication_role')` in the query.

## 2026-12-25 · Minor · Tests · The replacing-rule lookup is not tested for a table off the `search_path` or an `ENABLE ALWAYS` rule

`isReplacedByRule` in `src/explain/explain-plan.ts` passes the schema of the target to a `regclass` cast. If the schema were lost, `explain_query` would fail for a table outside the `search_path`, and no test would notice. Nor would one if `A` were dropped from the `ev_enabled` condition. Add both cases to "says that a plan is of another statement only when a rule replaces the explained one" in `tests/integration/explain-plan.test.ts`.
