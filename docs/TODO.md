# TODO

Follow-ups for this repository. Each entry is a heading of the form `## YYYY-MM-DD · <Critical|Major|Minor> · <Type> · <title>` followed by a short body: what happens, where in `src/`, and why it matters. An entry whose fix requires a breaking change starts its body with `_BREAKING CHANGE REQUIRED_`. The file is append-only, oldest entries first; delete an entry once it is resolved.

## 2026-11-26 · Minor · Docs · `AGENTS.md` lacks two rules that `zaggino/lazy-pg-mcp` has

Its agent instructions require the file itself to be updated in the same change that makes a statement in it wrong, and a lesson to be recorded for any non-obvious pitfall, not only after a correction from the user. Its tests follow "one test file per behaviour". Decide which of these to adopt in `AGENTS.md`.

## 2026-11-26 · Minor · Bug · A zero-column SELECT is reported as "no result set"

`executeResultSet` and `executeTable` in `src/sql/sql-driver.ts` both report a result with no columns and a statement without a result set as `columns: []`, so `execute_sql` answers "No results" for `SELECT FROM t`. Telling them apart needs the statement's command tag, which `QueryResultLike` does not carry yet.

## 2026-11-26 · Minor · Tooling · `promise-function-async` and `strict-boolean-expressions` are switched off

`oxlint.config.ts` switches off `typescript/promise-function-async` (50 findings) and `typescript/strict-boolean-expressions` (40) because some of their fixes change behaviour.

Of the `promise-function-async` findings, 24 are in `tests/`, and most of the rest are one-line delegations or the tool callbacks in `src/server.ts`, which can be marked `async` mechanically. About ten need judgement, because marking them `async` turns a synchronous throw into a rejection: `SafeSqlDriver.executeParamQuery` (`src/sql/safe-sql.ts`), `poolConnect` (`src/sql/sql-driver.ts`), and the methods with default parameters in `src/database-health/buffer-health-calc.ts`.

Replacing a truthiness check on a nullable string or boolean changes which values pass, for example `""`.

Go through the findings, keep the current behaviour unless a change is intended, and switch the rules back on.

## 2026-11-26 · Minor · Feature · Server discovery needs a URL-form server URI

Discovery of the databases on a config `servers` entry builds each database URI by replacing the path of the server URL (`#discoverSource` in `src/database-registry.ts`), so the server `uri` must be a `postgres://` or `postgresql://` URL. Key/value DSNs and `dbname=` query parameters are not supported and are reported as an error for that server. Support them by rewriting the `dbname` of a DSN or query string.

## 2026-11-26 · Minor · Feature · Discovered databases with reserved characters in their names cannot be used

`pg-connection-string` decodes the URL path with `decodeURI`, which leaves `%2F`, `%3F`, `%23` and the other reserved escapes in place, so `databaseUri` in `src/database-registry.ts` reports a discovered database named like `a/b` as an error instead of connecting (it would otherwise reach a database literally named `a%2Fb`). Support such names by passing the database name through the pool config instead of the URL.

## 2026-11-26 · Minor · Refactor · `SqlExecutor.pool` exists only to key per-pool caches

`getPostgresVersion` in `src/sql/extension-utils.ts` and the array-type cache in `src/sql/array-types.ts` key their caches by `poolCacheKey` (`executor.pool ?? executor`, `src/sql/sql-driver.ts`), because `DatabaseRegistry.use` builds a new driver on every call; that put an optional `pool` member on `SqlExecutor` with pass-through getters on `SafeSqlDriver` and `SqlDriver`, and the key of an `engineUrl` driver changes between the read and the write. Each call's driver now carries that call's abort signal, so one driver per connection no longer works. Key the cache by the `DbConnPool` (or `IdlePool`) the driver was built on, and remove `pool` from the interface.

## 2026-11-26 · Minor · Refactor · Session and pool idle timers are two implementations

`SessionStore` in `src/transports/sessions.ts` and `IdlePool` in `src/database-registry.ts` each hold a per-entry `setTimeout`, with the in-flight rule and `unref` written twice. A shared `IdleTimer` (start, pause while busy, clear) would serve both, and would own `MAX_IDLE_MINUTES`, the `setTimeout` limit that bounds both timers and is defined next to `IdlePool` for now.

## 2026-11-27 · Minor · Tests · Gaps in the cancellation and statement-timeout tests

Untested: `cancel_query` in one session cannot list or cancel another session's calls; `--statement-timeout` reaches the registry and the server instructions through `main` (the config tests stop at `resolveConfig`).

## 2026-11-27 · Minor · Refactor · Split `src/sql/sql-driver.ts`

`src/sql/sql-driver.ts` is about 880 lines and holds six concerns: password masking (`obfuscatePassword`, `maskError`), the error classes and their classifier, the pg adapter with the CancelRequest wire protocol (`pgPool`, `sendCancelRequest`, `poolConfig`, the pool constants), the per-call transaction runner (`executeWithClient`), `DbConnPool` and `SqlDriver`. `src/sql/connection-queue.ts` also imports its types from it while it imports `queuedPool` back. Move `PoolLike`/`ClientLike` and the pg adapter into `src/sql/pg-pool.ts` and the masking into its own module.

## 2026-11-27 · Minor · Refactor · Some stderr lines have no level prefix

About 16 `logLine` calls in `src/` (the SQL driver, index advisor, explain, the registry's idle-pool close and the fatal error in `src/index.ts`) write unprefixed lines, while the rest use `log(level, ...)` with an `INFO:`/`WARNING:`/`ERROR:` prefix. Stderr mixes both styles and the severity of the unprefixed lines is lost. Move them to `log(level, ...)` with the right level. The CLI usage error in `src/cli.ts` stays unprefixed; if it is the only caller left, keep `logLine` for it alone. `parameterTypes` attempts Postgres refuses are each logged as "Error executing query" (up to 20 for one query, `src/sql/type-inference.ts`), so the level chosen for that line should suit an expected refusal.

## 2026-11-27 · Minor · Docs · Code comments cite upstream as the reason for behaviour

About 12 lines in `src/` and 5 in `tests/` that mention upstream or Python, and two reasons in `oxlint.config.ts`, give upstream as the reason for a behaviour: inline lint-disable reasons ("as upstream does"), doc comments such as the one on `logLine` in `src/log.ts`, and test names such as "lists the eleven tools in upstream order". Since upstream is no longer a specification (`AGENTS.md`, "Upstream is a reference"), they read as constraints that no longer exist. Sweep them in one change: reword each one to give the real reason, or turn it into a TODO entry where the behaviour itself should change.

## 2026-11-28 · Minor · Refactor · `SqlExecutor` carries parameters only `SafeSqlDriver` uses

`executeResultSet(query, params?, options?)` is part of the public seam, but only `SafeSqlDriver` passes `params` to its inner driver. `options` (`QueryOptions`, also on `executeTable`) has one public user, `execute_sql`, which passes `autocommit` to `executeTable`: only `SafeSqlDriver` passes `restrictedSession`, `readOnly` and `precheck`, and `SafeSqlDriver` ignores any it is given. Type `SafeSqlDriver`'s inner driver as the concrete driver contract and shrink the public seam to `executeResultSet(query)` and `executeTable(query, { autocommit })`. Also move the static `SafeSqlDriver.executeParamQuery`, which works on any executor, to a free function next to `queryRows`. The shrunk seam must still let `SafeSqlDriver` force a READ ONLY transaction.

## 2026-11-28 · Minor · Refactor · The driver has two row paths

`ClientLike` has `query` (object rows) and `queryArrays` (array rows, `execute_sql` only), with `QueryResultLike`/`ArrayResultLike` and a fake pool that tells the shapes apart (`tests/support/fake-pool.ts`). Make pg array row mode the only wire representation: `executeTable` becomes the one primitive and `executeResultSet` builds object rows from it (last duplicate wins, as pg does), which removes `queryArrays`, `QueryResultLike` and the shape sniffing in the fake pool. Not tagged breaking.

## 2026-11-28 · Minor · Feature · Object listings omit `MAINTAIN` and column-level privileges

The `privileges` arrays in `src/tools/objects.ts` come from `has_table_privilege` on the relation for a fixed list of privileges. `MAINTAIN` (PostgreSQL 17) is left out because older servers reject it, and a role whose only grants are on columns gets `[]` although it can read those columns. Add `MAINTAIN` when the server is 17 or later (`getPostgresVersion` in `src/sql/extension-utils.ts`), and report column-level grants, for example as a per-column `privileges` array in `get_object_details`.

## 2026-11-28 · Minor · Refactor · The hypothetical index check compares each part and then the whole

`checkHypotheticalIndex` in `src/explain/hypothetical-index.ts` parses a reference `CREATE INDEX i ON t (c)` on every call, compares the table and each column parse against it, and then compares the generated definition with the composition. The last comparison alone already proves hypopg gets exactly the requested index; the per-part comparisons only make the error name the table or the column. Keep only the one-element check per column and compare the definition with `{ relation, accessMethod, elements, including: [], whereClause: undefined, unique: false }`, accepting that some rejections then name the definition instead of the part.

## 2026-11-28 · Minor · Refactor · `src/sql/index-definition.ts` holds the CREATE INDEX parser and the value class

`parseIndexStmt`, its field allowlists and `withoutLocations` (parse-tree shape validation used by `src/sql/query-validator.ts` and `src/explain/hypothetical-index.ts`) sit above the unrelated `IndexDefinition` value class, so the restricted validator imports the value-class module to reach the parser. Move the parser to `src/sql/index-stmt.ts` and leave `IndexDefinition` and `namePart` where they are.

## 2026-11-29 · Minor · Bug · A failed array-type lookup can still follow a COMMIT the SQL issued itself

In unrestricted mode, SQL that ends its own transaction (`COMMIT; SELECT ...`) has its later statements and the array-type lookup (`decodeArrayColumns`, which `executeSql` in `src/tools/sql.ts` runs in the call's `transaction`) run outside the call's transaction, so a cancelled or timed-out lookup returns `isError` after a committed write. Remedy idea: report such a failure as the undecoded result with a warning when the transaction is no longer open. `pg` exposes no flag for that; a `SELECT txid_current_if_assigned()` or tracking the `ReadyForQuery` status would be needed.

## 2026-11-29 · Minor · Refactor · The restricted-mode rule checks read raw parse-tree JSON

`QueryValidator` in `src/sql/query-validator.ts` walks the tree through `classifyField` (`src/sql/pg-ast.ts`), but the rule checks it calls (`nameParts`, `stringConstant`, `constantStringArgument`, `checkExplain`) still decode their nodes from raw JSON with `asWrappedNode` and `isJsonObject`. The walk and the rules therefore read the tree two ways. Port them to `AstNode` accessors, but not naively: `nameParts` throws on a name part that is not a `String` node, while `nodes()` and `strings()` drop such parts silently, so a direct port would loosen a restricted-mode check.

## 2026-11-30 · Minor · Security · DDL between the shadow check and the query is not seen

The precheck (`shadowPrecheck` in `src/sql/shadow-check.ts`, run by `ClientExecutor` in `src/sql/sql-driver.ts`) reads the catalogs before the query in the same transaction, but catalog lookups for name resolution use the latest committed state, not the transaction snapshot, so a function or operator committed in between is resolved without being checked. The window is narrow and needs concurrent DDL rights.

## 2026-11-30 · Minor · Performance · The shadow precheck adds a round trip to every restricted statement

`SafeSqlDriver` in `src/sql/safe-sql.ts` sends `shadowPrecheck` (`src/sql/shadow-check.ts`) before every restricted statement, including each internal query of the health checks and every `EXPLAIN` the index advisor sends, and again for each query a `transaction` body sends through its `SafeQueryExecutor`. The operator list always holds the implicit comparison set, and the unseen-cast, domain CHECK and range arms take no names, so they never skip; the type arm is a recursive query over `pg_type`, and the `trusted_owner` CTE calls `pg_has_role` once per role. Remembering the names already cleared on the call's `ClientExecutor` (`src/sql/sql-driver.ts`) for the rest of its transaction would remove the repeats.

## 2026-11-30 · Minor · Performance · The session reset sends two or three statements after every query

`resetAndRelease` (`src/sql/sql-driver.ts`) resets the session (`src/sql/session.ts`) on every connection that goes back to the pool: `DISCARD ALL`, which cannot share a message, and the hypopg function lookup, plus a third statement calling hypopg's functions when the extension is installed. A call does not wait for its last reset, but each further query of the same tool call (health checks, `EXPLAIN`s of the index advisor) waits for the one before it. The statements also appear in `pg_stat_statements` (and so in `get_top_queries`) with a call count equal to the server's. Folding the session settings into the reset's message, or skipping the lookup with a per-pool flag invalidated by `CREATE`/`DROP EXTENSION`, would cut that.

## 2026-11-30 · Minor · Feature · Advisor candidates are generated in one column order per set

`generateCandidates` in `src/index/dta-calc.ts` generates each column set in one order (`orderIndexColumns`): columns compared for equality, then other filter columns, then ORDER BY-only columns, by name within each group. The groups are workload-wide: a column leads as an equality when any query compares it for one, even if the heaviest query uses it as a range. Two columns of the same group are ordered by name, not by selectivity. Ordering by per-query weight or `pg_stats` selectivity, or evaluating more than one order per set, would let the advisor find better leading columns.

## 2026-11-30 · Minor · Security · Allowlisted function names reach superuser-owned extension overloads

The function allowlist in `src/sql/allowlists.ts` is checked by name, and the shadow arm of `shadowPrecheck` (`src/sql/shadow-check.ts`) exempts extension members a superuser or trusted role (`--trusted-roles`) owns, so an installed extension's function that shares a name with an allowlisted one (`name`, `oid`, `path` and `timezone` are generic examples) is callable, by call syntax or attribute notation, whatever it does. A lesser role can no longer plant one this way, but an extension a superuser or trusted role installed can ship one. No stock contrib extension is known to ship such a function. Option: refuse a non-`pg_catalog` overload of an allowlisted name unless its extension is on a list.

## 2026-12-01 · Minor · Refactor · The restricted-mode type arm could become a name-independent cast arm

Since domain CHECKs moved to a name-independent arm, `typeArm` in `src/sql/shadow-check.ts` only refuses a named type that reaches the target of a cast function no trusted owner owns, and needs a recursive `pg_type` query, `UsedNames.types` and `#recordCallable` in `src/sql/query-validator.ts`, and refuses a qualified column named like such a type. Dropping the context and JSON filter from the unseen-cast arm, so that every call is refused while any cast function no trusted owner owns exists, refuses a strict superset and would delete all of that, but refuses every call in a database with an untrusted explicit cast instead of only the calls that name its type. Decide whether that trade is worth it.

## 2026-12-10 · Minor · Tests · Discovery server and pool retirement paths without a test

Four paths in the server resolution and pool retirement have no unit test:

- `IdlePool.retire()` in `src/database-registry.ts`: that it still settles when the pool's close fails; that a retired pool closes by itself once its last call in flight finishes, without `closeAll`; and that the registry then drops it from its retired set, so `closeAll` does not end it again.
- `resolveServer` in `src/config.ts`: that a `${VAR}` holding a string that is not a URL resolves to the error with an empty label.
- The registry listing: that a server whose resolved URI is an error with a non-empty label lists that label as `server` and names it in the unknown-name message. The existing case uses an empty label.
- The `${VAR}` success path: that an expanded URI gets the port and database defaults and its label. The resolution table in `tests/unit/config.test.ts` feeds only literal URIs.

Add the retirement and listing cases to `tests/unit/database-registry.test.ts` and the resolution cases to `tests/unit/config.test.ts`.

## 2026-12-11 · Minor · Refactor · The index advisor carries raw EXPLAIN JSON instead of plan trees

`ExplainPlanTool.generateExplainPlanWithHypotheticalIndexes` (`src/explain/explain-plan.ts`) returns the first EXPLAIN element as `unknown`, without the object check `runExplainQuery` makes. The advisor then validates it again in several places: `isEmptyPlan`, the `isJsonObject` copy in `getExplainPlanWithIndexes`, and `extractCostFromJsonPlan` in `src/index/index-opt-base.ts`, plus `ExplainPlanArtifact.formatPlanSummary` and `createPlanDiff` in `src/artifacts.ts`, which re-parse it inside `try`/`catch` and return `null`. Return a parsed `PlanNode` (or `null`) from one checked helper shared with `runExplainQuery`, and cache trees. Cost then becomes `totalCost`, and the advisor's before, after and diff plan text can use `formatPlanNode` and `diffPlanTrees` directly, the same comparison `HypotheticalPlanComparison` gives `explain_query`. Decide whether a non-numeric `Total Cost` still throws or becomes an infinite cost.

## 2026-12-21 · Minor · Feature · A procedure or DO block that commits fails in unrestricted mode

`execute_sql` runs `CALL` and `DO` inside the call's `BEGIN`, so a body that commits or rolls back fails with "invalid transaction termination". `standaloneStatement` (`src/sql/standalone.ts`) could run them without one, but `CALL` can return rows, and a failed array-type lookup (`decodeArrayColumns`) would then follow a commit, so that failure needs its own error text.

## 2026-12-21 · Minor · Feature · Statements newer than the parser always run in a transaction

`standaloneStatement` (`src/sql/standalone.ts`) treats SQL that `libpg-query` 18 cannot parse as an ordinary statement, so one that PostgreSQL 19 added and refuses inside a transaction, such as `REPACK`, fails in unrestricted `execute_sql`. Add its node type once the parser knows it. For the same reason `explain_query` refuses a query with PostgreSQL 19-only syntax (`requireOneStatement` in `src/sql/one-statement.ts`), which a parser upgrade alone fixes.

## 2026-12-22 · Minor · Refactor · A column's type is modelled in two ways

The parse-tree side describes a type as `SqlType` (`src/sql/expressions.ts`: a name and `isArray`), and `ColumnProfile` (`src/sql/column-profile.ts`) as `typeName` (`_int4` for an array) with a nullable `elementType`. `catalogTypeName` in `src/sql/pg-types.ts` only converts between them for `accepts` in `src/sql/param-values.ts`, which also derives "is an array" from `elementType` in several places. Give the profile one `type: SqlType` and delete the conversion.

## 2026-12-22 · Minor · Refactor · Every use of the column walk also classifies the parameters

`collectColumns` and `tablesRead` in `src/sql/column-collector.ts` run the same `ColumnWalk` as `collectParameters`, so they also classify every parameter through `ParameterUses` and drop the result. A fault in that code can then break candidate generation and the workload filter, which do not need it. Pass `ParameterUses` to the walk only from `collectParameters`.

## 2026-12-22 · Minor · Tests · The parameter binder's integration tests sit in the advisor's file

Three tests in `tests/integration/dta-calc.test.ts` are about `SqlBindParams` (`src/sql/bind-params.ts`), and the file has more than 1,500 lines. Move them into `tests/integration/bind-params.test.ts`.

## 2026-12-22 · Minor · Feature · Parameters of an UPDATE, DELETE or INSERT get no value from column statistics

The walk in `src/sql/column-collector.ts` has no scope for the target table of a data-modifying statement, so outside a SELECT in it a parameter gets a constant of the type Postgres infers, not a value from the statistics of its column. The plan can then differ from the plan for the values the application sends.

## 2026-12-22 · Minor · Refactor · A type on its own is read as a column with no statistics

`PROFILE_QUERY` in `src/sql/column-profile.ts` takes either a type oid or a column, by which of its placeholders are NULL, and `ColumnProfiles.ofType` returns a `ColumnProfile` whose statistics are always null. Split it: add `atttypid` to the columns `src/sql/catalog-columns.ts` reads, look a type up by oid alone as a `TypeProfile`, and make `ColumnProfile` that plus the `pg_stats` row. The compiler then shows that no statistics reach the value of an inferred type. It costs one more cached query per distinct type.

## 2026-12-22 · Minor · Bug · Some repeated or mixed expressions still leave untyped parameters guessed

Three query shapes are not covered by the type inference for untyped parameters. When a query has both `date_expression + $1` and `interval_expression + $2`, neither on a plain column, `findStandIn` in `src/sql/type-inference.ts` writes all the parameters it does not ask for in one way: NULL leaves the date operator ambiguous (42725), and the guessed value is not an interval (42883). Postgres then accepts no stand-in, and all of the query's untyped parameters can fall back to guesses. An expression inside a subquery that repeats a GROUP BY key of the outer query is not linked to it, because `expressionsOf` in `src/sql/repeated-expressions.ts` does not enter the queries inside a `SelectStmt`, so the two copies get different numbers and Postgres can reject the statement. Two expressions that Postgres takes as the same but that are written differently are not linked either, because the comparison is of the syntax of the text: `date_trunc('day', age(t.created) + $1)` with `GROUP BY date_trunc('day', age(created) + $2)`, and `pg_catalog.to_char(...)` beside `to_char(...)`. Postgres refuses each with two numbers (42803) and accepts it with one.

## 2026-12-22 · Minor · Performance · Many ORDER BY items that name one wide expression block the server

The walk in `src/sql/column-collector.ts` resolves each ORDER BY and DISTINCT ON item to the output column it names and walks that expression again for every item. The time is the product of the number of items and the size of the expression, and it is spent in synchronous code that no timeout or cancellation can interrupt. `SELECT ARRAY[a, a, ..., $1] FROM t ORDER BY 1, 1, ...` with 2000 of each is 12 KB and takes 3.4 s. Walk each named expression once per clause, as `keysOf` in `src/sql/repeated-expressions.ts` does by keeping one entry per `fields` object.
