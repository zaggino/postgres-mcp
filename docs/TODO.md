# TODO

Follow-ups for this repository. Each entry is a heading of the form `## YYYY-MM-DD · <Critical|Major|Minor> · <Type> · <title>` followed by a short body: what happens, where in `src/`, and why it matters. An entry whose fix requires a breaking change starts its body with `_BREAKING CHANGE REQUIRED_`. The file is append-only, oldest entries first; delete an entry once it is resolved.

## 2026-11-26 · Minor · Bug · Shutdown does not cover SIGHUP or a closed stdout

`src/main.ts` installs handlers for SIGTERM and SIGINT and reacts to stdin closing, but not to SIGHUP. Whether a reply written after the client closed stdout (EPIPE) ends the process without closing the pool has not been checked; `zaggino/lazy-pg-mcp` records that failure for itself. Handle SIGHUP, and route a stdout `error` through `shutdown()` if the check shows the problem.

## 2026-11-26 · Minor · Docs · `AGENTS.md` lacks two rules that `zaggino/lazy-pg-mcp` has

Its agent instructions require the file itself to be updated in the same change that makes a statement in it wrong, and a lesson to be recorded for any non-obvious pitfall, not only after a correction from the user. Its tests follow "one test file per behaviour". Decide which of these to adopt in `AGENTS.md`.

## 2026-11-26 · Minor · Bug · A zero-column SELECT is reported as "no result set"

`executeResultSet` and `executeTable` in `src/sql/sql-driver.ts` both report a result with no columns and a statement without a result set as `columns: []`, so `execute_sql` answers "No results" for `SELECT FROM t`. Telling them apart needs the statement's command tag, which `QueryResultLike` does not carry yet.

## 2026-11-26 · Minor · Bug · Restricted mode rejects `VACUUM <table>` and `ANALYZE <table>`

`VacuumRelation` is not in the node allowlist in `src/sql/allowlists.ts`, so `SafeSqlDriver` in `src/sql/safe-sql.ts` accepts only the bare forms.

## 2026-11-26 · Minor · Refactor · Node allowlist contains planner-only node types

The node allowlist in `src/sql/allowlists.ts` includes types that appear only in planned or analysed trees, never in a raw parse tree from `libpg-query`. They are dead entries and obscure what is actually allowed.

## 2026-11-26 · Minor · Bug · Statements that cannot run in a transaction fail in unrestricted mode

`executeWithClient` in `src/sql/sql-driver.ts` wraps every query in `BEGIN`/`COMMIT`, so `CREATE INDEX CONCURRENTLY`, `VACUUM` and similar fail.

## 2026-11-26 · Minor · Bug · Infinite-cost fallback plan cannot become an artifact

The fallback plan built in `src/explain/explain-plan.ts` has no `Node Type`, so `ExplainPlanArtifact` in `src/artifacts.ts` cannot be created from it.

## 2026-11-26 · Minor · Bug · Index-health column split breaks on expression indexes

`src/database-health/index-health-calc.ts` splits column lists on `", "`, so an expression index containing a comma is split into bogus columns.

## 2026-11-26 · Minor · Security · Publishing has no approval gate

The `main` environment that `.github/workflows/release-please.yml` publishes from only restricts deployments to the `main` branch, so merging a release PR (or dispatching the workflow with `publish`) publishes to npm without a second person's approval. Required reviewers cannot simply be added to `main`: the `release-please` job uses it too and would then wait for approval on every push. Move the `publish` job to its own environment (and the npm trusted publisher with it) with required reviewers, "Prevent self-review" on and admin bypass off, or the person who triggers a run can approve it alone. (Creating `v*` tags, which the publish guard trusts, is already limited to admins by the "release tags: creation" ruleset.)

## 2026-11-26 · Minor · Refactor · `ALLOWED_EXTENSIONS` is unreachable in restricted mode

`CREATE EXTENSION` cannot run in a read-only transaction, so the allowlist in `src/sql/allowlists.ts` never takes effect. Trim it or document why it stays.

## 2026-11-26 · Minor · Tooling · `promise-function-async` and `strict-boolean-expressions` are switched off

`oxlint.config.ts` switches off `typescript/promise-function-async` (50 findings) and `typescript/strict-boolean-expressions` (40) because some of their fixes change behaviour.

Of the `promise-function-async` findings, 24 are in `tests/`, and most of the rest are one-line delegations or the tool callbacks in `src/server.ts`, which can be marked `async` mechanically. About ten need judgement, because marking them `async` turns a synchronous throw into a rejection: `SafeSqlDriver.executeParamQuery` (`src/sql/safe-sql.ts`), `poolConnect` (`src/sql/sql-driver.ts`), and the methods with default parameters in `src/index/presentation.ts` and `src/database-health/buffer-health-calc.ts`.

Replacing a truthiness check on a nullable string or boolean changes which values pass, for example `""`. Triage these five first, because they are not that case:

- `!this.timeout` in `src/sql/safe-sql.ts`, where `0` means no timeout.
- `any` values in conditionals in `src/database-health/index-health-calc.ts`, `src/index/dta-calc.ts`, `src/index/index-opt-base.ts` and `src/tools/objects.ts`.

Go through the findings, keep the current behaviour unless a change is intended, and switch the rules back on.

## 2026-11-26 · Minor · Feature · Server discovery needs a URL-form server URI

Discovery of the databases on a config `servers` entry builds each database URI by replacing the path of the server URL (`#discoverSource` in `src/database-registry.ts`), so the server `uri` must be a `postgres://` or `postgresql://` URL. Key/value DSNs and `dbname=` query parameters are not supported and are reported as an error for that server. Support them by rewriting the `dbname` of a DSN or query string.

## 2026-11-26 · Minor · Feature · Discovered databases with reserved characters in their names cannot be used

`pg-connection-string` decodes the URL path with `decodeURI`, which leaves `%2F`, `%3F`, `%23` and the other reserved escapes in place, so `databaseUri` in `src/database-registry.ts` reports a discovered database named like `a/b` as an error instead of connecting (it would otherwise reach a database literally named `a%2Fb`). Support such names by passing the database name through the pool config instead of the URL.

## 2026-11-26 · Minor · Performance · Unknown database names rerun discovery and open pools have no cap

`DatabaseRegistry.use` in `src/database-registry.ts` reruns discovery on every server for each unknown `database` value, so a model looping over wrong names queries every server each time. Each database used gets its own pool (up to 5 connections) that stays open for `idleMinutes`, with no limit on how many are open at once, so a server with many databases can reach `max_connections`. Add a short negative cache for unknown names, and a cap on open pools.

## 2026-11-26 · Minor · Refactor · Server URIs are validated in two places

`configServer` in `src/config.ts` checks a server `uri` only when it has no `${VAR}`, so `#discoverSource` in `src/database-registry.ts` checks it again after expansion on every discovery run, and `config.ts` imports `isPostgresUrl` and `NOT_A_POSTGRES_URL` from the registry for that. Validate once in `config.ts` after expansion (a fatal `CliError` for a literal URI, a `{ error }` spec for an expanded one), seed `SourceState.error` and the source pool in the registry constructor, and drop the re-check, the lazy pool creation inside the `try` and the dead `'error' in source.uri` ternary in `list()`.

## 2026-11-26 · Minor · Refactor · `SqlExecutor.pool` exists only to key the version cache

`getPostgresVersion` in `src/sql/extension-utils.ts` keys its cache by `sqlDriver.pool ?? sqlDriver`, because `DatabaseRegistry.use` builds a new driver on every call; that put an optional `pool` member on `SqlExecutor` with pass-through getters on `SafeSqlDriver` and `SqlDriver`, and the key of an `engineUrl` driver changes between the read and the write. Each call's driver now carries that call's abort signal, so one driver per connection no longer works. Key the cache by the `DbConnPool` (or `IdlePool`) the driver was built on, and remove `pool` from the interface.

## 2026-11-26 · Minor · Refactor · Pool retirement is tracked in two places

`IdlePool` in `src/database-registry.ts` has `#retired` and `isFinished`, and the registry keeps its own `#retired` set that `#retireStalePools` sweeps only on the next discovery. Let `retire()` return a promise that settles once the pool has drained and closed, and remove the pool from the set when it settles; `isFinished` and the sweep go.

## 2026-11-26 · Minor · Tests · Gaps in the multi-database tests

Untested so far: `--idle-minutes` and config `idleMinutes` above 35791 are rejected; `list_databases` shows `open` with a counting-down `idle_seconds_left` after a successful call; a server whose `${VAR}` is unset shows the error in `servers[].error` and its databases are unknown; an invalid `--database` name, a duplicate name, an unreadable config file. Add one case each to `tests/unit/config.test.ts` and `tests/unit/database-registry.test.ts`.

## 2026-11-26 · Minor · Refactor · Session and pool idle timers are two implementations

`SessionStore` in `src/transports/sessions.ts` and `IdlePool` in `src/database-registry.ts` each hold a per-entry `setTimeout`, with the in-flight rule and `unref` written twice. A shared `IdleTimer` (start, pause while busy, clear) would serve both, and would own `MAX_IDLE_MINUTES`, the `setTimeout` limit that bounds both timers and is defined next to `IdlePool` for now.

## 2026-11-27 · Minor · Refactor · Resolve each discovery server once instead of per discovery and per listing

`src/database-registry.ts` parses a server's URI in `isPostgresUrl`, `serverUriWithDefaults` and `serverLabel` on every discovery and every `list_databases`, and `#discoverSource` and `list()` each branch on `'uri' in source.uri`. The source URI cannot change after construction, so resolve it once when the registry is built into `{ uri, label } | { error }` (protocol check, port and database defaults, label) and keep it on `SourceState`. That removes the repeated parsing and the branches, and the label is then the host of the connect URI by construction. Decide whether a non-postgres URI keeps its host label next to its error.

## 2026-11-27 · Minor · Tests · An explicit database in a server URI is not tested to survive the defaults

The port is covered: `tests/unit/list-databases.test.ts` labels a `:5433` server and `tests/unit/database-registry.test.ts` a `?port=6543` one. The database is not: every discovery test either leaves it out or uses `/postgres`, which equals the default, so a bug in `serverUriWithDefaults` that always replaced the database would pass. Add a case with an explicit non-default database (for example `postgresql://u:p@h:6543/other`: discovery connects to `other`) and one for the trailing-slash form `postgresql://u:p@h:6543/` (database becomes `postgres`, port kept).

## 2026-11-27 · Minor · Bug · Shutdown waits without limit for running statements

`shutdown()` in `src/main.ts` awaits `registry.closeAll()`, which ends every pool with `pool.end()`. node-postgres resolves `pool.end()` only once every client is released, including clients still running a statement, so shutdown lasts as long as the longest running call: up to the statement timeout (30 s by default in restricted mode, none by default in unrestricted mode). On stdio this starts when the client closes stdin. A client that does not kill the server leaves it running until the statement finishes. A client that does kill it after a short grace period leaves the statement running in postgres, because postgres does not notice the closed socket while a statement executes. Some clients wait only about half a second between closing stdin and SIGKILL. Bound `closeAll` (a few seconds), then cancel the statements still running and destroy their clients. The cancel path exists: aborting the `signal` a `SqlDriver` was built with (`src/sql/sql-driver.ts`) sends a CancelRequest for its running statement, so shutdown can abort the signals of the calls in flight.

## 2026-11-27 · Minor · Security · Query cancel requests are sent without TLS

`sendCancelRequest` in `src/sql/sql-driver.ts` sends the CancelRequest (backend pid and secret key) over plain TCP even when the connection uses TLS, as libpq and pg do; an observer on the network path can then cancel that connection's statements. Postgres 18 / protocol 3.2 allows cancel over TLS; send it over TLS when the connection uses it.

## 2026-11-27 · Minor · Bug · list_databases and discovery ignore cancellation

`list_databases` in `src/server.ts` gets no call signal, and discovery triggered by an unknown name (`DatabaseRegistry.use`) runs before the call's driver exists, so cancelling either call leaves the discovery query running (bounded by the statement timeout).

## 2026-11-27 · Minor · Tests · Gaps in the cancellation and statement-timeout tests

Untested: `cancel_query` in one session cannot list or cancel another session's calls; an explicit `statementTimeoutSeconds: 0` in restricted mode sends no `SET statement_timeout`; `--statement-timeout` reaches the registry and the server instructions through `main` (the config tests stop at `resolveConfig`).

## 2026-11-27 · Minor · Refactor · Split `src/sql/sql-driver.ts`

`src/sql/sql-driver.ts` is about 670 lines and holds six concerns: password masking (`obfuscatePassword`, `maskError`), the error classes and their classifier, the pg adapter with the CancelRequest wire protocol (`pgPool`, `sendCancelRequest`, `poolConfig`, `customTypes`, the pool constants), the per-call transaction runner (`executeWithClient`), `DbConnPool` and `SqlDriver`. `src/sql/connection-queue.ts` also imports its types from it while it imports `queuedPool` back. Move `PoolLike`/`ClientLike` and the pg adapter into `src/sql/pg-pool.ts` and the masking into its own module.

## 2026-11-27 · Minor · Refactor · Each tool is split between `src/server.ts` and `src/tools/`

`createServer` in `src/server.ts` holds each database tool's name, description, zod schema and description constants, while its body lives in `src/tools/objects.ts` or `src/tools/analysis.ts`; eight lambdas map the snake_case arguments to positional parameters, so adding a parameter touches two files and the adapter. Let the tools modules export whole tool definitions (name, description, annotations, `errorLog`, `inputSchema`, `body(sqlDriver, args)`, typed through a small `defineDatabaseTool` helper; `execute_sql`'s as a function of the access mode) and have `createServer` loop over them, leaving it the register helper, `list_databases` and `cancel_query`. Regroup the tools by what they do while at it: `analysis.ts` also holds `execute_sql` and `explain_query`.

## 2026-11-27 · Minor · Refactor · `offersCancelQuery` lives in the instructions module

`offersCancelQuery` in `src/server-instructions.ts` decides whether `createServer` (`src/server.ts`) registers `cancel_query`, and `server.ts` imports it back from the module that only renders the instructions text. Let `createServer` (or `DatabaseRegistry`, which owns the access mode) make that decision and pass it to `serverInstructions`, so the instructions module only renders text.

## 2026-11-27 · Minor · Tests · Shutdown state is module-level

`src/main.ts` keeps `shutdownInProgress` and `removeSignalHandlers` as module variables, so `shutdown` refuses to run twice per module load and `tests/unit/shutdown.test.ts` has to re-import `main.ts` after `vi.resetModules()` for every test. Hold that state in an object that `main` creates (and `shutdown` receives), so tests can run it without reloading the module.

## 2026-11-27 · Minor · Refactor · Some stderr lines have no level prefix

About 30 `logLine` calls in `src/` (the SQL driver, index advisor, bind parameters, explain, health, top queries, extension utilities, the registry's idle-pool close and the fatal error in `src/index.ts`) write unprefixed lines, while the rest use `log(level, ...)` with an `INFO:`/`WARNING:`/`ERROR:` prefix. Stderr mixes both styles and the severity of the unprefixed lines is lost. Move them to `log(level, ...)` with the right level. The CLI usage error in `src/cli.ts` stays unprefixed; if it is the only caller left, keep `logLine` for it alone.

## 2026-11-27 · Minor · Refactor · Replace the Python-imitating helpers

Several helpers exist only to reproduce Python's output or semantics: `pyTypeName` in `src/py-format.ts` (`<class 'dict'>` in the EXPLAIN result checks in `src/explain/explain-plan.ts`), `pyLog` and `pyDivide` in `src/index/dta-calc.ts`. Replace `pyTypeName` with plain messages such as "expected a JSON array from EXPLAIN", and replace the arithmetic helpers with plain JavaScript where the Python error cases cannot occur.

## 2026-11-27 · Minor · Docs · Code comments cite upstream as the reason for behaviour

About 34 lines in `src/` and 6 in `tests/` that mention upstream or Python, and two reasons in `oxlint.config.ts`, give upstream as the reason for a behaviour: inline lint-disable reasons ("as upstream does", "mirrors upstream"), doc comments such as the one on `logLine` in `src/log.ts`, and test names such as "lists the eleven tools in upstream order". Since upstream is no longer a specification (`AGENTS.md`, "Upstream is a reference"), they read as constraints that no longer exist. Sweep them in one change: reword each one to give the real reason, or turn it into a TODO entry where the behaviour itself should change.

## 2026-11-28 · Minor · Refactor · Tuples and forwarding classes in the advisor and explain code

Shapes carried over from Python that TypeScript would write as named objects and interfaces:

- `QueryWeight` and `IndexConfiguration` (`src/index/index-opt-base.ts`) are tuples, labelled but read by position.
- Two functions return a tuple: `checkPostgresVersionRequirement` (`src/sql/extension-utils.ts`) returns `[boolean, string]`, and `replaceQueryParametersIfNeeded` (`src/explain/explain-plan.ts`) returns `[query, useGenericPlan]`. The only caller of `checkPostgresVersionRequirement` discards the message.
- `IndexRecommendation` is five getters forwarding to its `IndexDefinition` plus two mutable fields. `IndexRecommendationAnalysis` copies an `Init` interface field by field into a class and adds forwarding getters and `toIndex()`.

Replace the tuples with `{ query, stmt, weight }`, `{ indexes, cost }` and `{ query, useGenericPlan }`, and return a boolean for the version requirement. Turn the two recommendation classes into readonly interfaces. No output changes.

## 2026-11-28 · Minor · Refactor · `SqlExecutor` carries parameters only `SafeSqlDriver` uses

`executeResultSet(query, params?, forceReadonly?, options?)` and `executeTable(query, forceReadonly?, options?)` are the public seam, but only `SafeSqlDriver` passes `params` and `forceReadonly` to its inner driver, and `SafeSqlDriver` ignores the `forceReadonly` it receives. Type `SafeSqlDriver`'s inner driver as the concrete driver contract and shrink the public seam to `executeResultSet(query, options?)` (`options.cleanup` is used by the explain tool) and `executeTable(query, options?)` (`options.cleanup` is used by `execute_sql`). Also move the static `SafeSqlDriver.executeParamQuery`, which works on any executor, to a free function next to `queryRows`.

## 2026-11-28 · Minor · Refactor · The outputSchema rule is held by convention, not types

`registerDatabaseTool` in `src/server.ts` sets `isError` on every failure of a tool with an `outputSchema`, which holds only because such a tool's body throws instead of returning an error result (`src/tools/analysis.ts`). A body that returns `formatError(...)` or text without `structuredContent` type-checks and then fails SDK output validation with an opaque error. Let the wrapper build `{ content, structuredContent }` from a typed body return for these tools; it fits with "Each tool is split between `src/server.ts` and `src/tools/`".

## 2026-11-28 · Minor · Refactor · The driver has two row paths

`ClientLike` has `query` (object rows) and `queryArrays` (array rows, `execute_sql` only), with `QueryResultLike`/`ArrayResultLike` and a fake pool that tells the shapes apart (`tests/support/fake-pool.ts`). Make pg array row mode the only wire representation: `executeTable` becomes the one primitive and `executeResultSet` builds object rows from it (last duplicate wins, as pg does), which removes `queryArrays`, `QueryResultLike` and the shape sniffing in the fake pool. Not tagged breaking.

## 2026-11-28 · Minor · Feature · Object listings omit `MAINTAIN` and column-level privileges

The `privileges` arrays in `src/tools/objects.ts` come from `has_table_privilege` on the relation for a fixed list of privileges. `MAINTAIN` (PostgreSQL 17) is left out because older servers reject it, and a role whose only grants are on columns gets `[]` although it can read those columns. Add `MAINTAIN` when the server is 17 or later (`getPostgresVersion` in `src/sql/extension-utils.ts`), and report column-level grants, for example as a per-column `privileges` array in `get_object_details`.

## 2026-11-28 · Minor · Refactor · The hypothetical index check compares each part and then the whole

`checkHypotheticalIndex` in `src/explain/hypothetical-index.ts` parses a reference `CREATE INDEX i ON t (c)` on every call, compares the table and each column parse against it, and then compares the generated definition with the composition. The last comparison alone already proves hypopg gets exactly the requested index; the per-part comparisons only make the error name the table or the column. Keep only the one-element check per column and compare the definition with `{ relation, accessMethod, elements, including: [], whereClause: undefined, unique: false }`, accepting that some rejections then name the definition instead of the part.

## 2026-11-28 · Minor · Refactor · `src/sql/index-definition.ts` holds the CREATE INDEX parser and the value class

`parseIndexStmt`, its field allowlists and `withoutLocations` (parse-tree shape validation used by `src/sql/query-validator.ts` and `src/explain/hypothetical-index.ts`) sit above the unrelated `IndexDefinition` value class, so the restricted validator imports the value-class module to reach the parser. Move the parser to `src/sql/index-stmt.ts` and leave `IndexDefinition` and `namePart` where they are.

## 2026-11-29 · Minor · Tests · PostgreSQL 18 and 19 are not in the integration matrix

AWS RDS, Aurora and the community support PostgreSQL 18, and 19 is released, but `ALL_VERSIONS` in `tests/support/postgres.ts` stops at 17. Add `'18'` and `'19'` once the HypoPG build in `tests/Dockerfile.postgres-hypopg` works on their images, then update the supported versions in `AGENTS.md`, the README and `docs/upstream.md`. Upstream added both in [crystaldba/postgres-mcp#262](https://github.com/crystaldba/postgres-mcp/pull/262).

## 2026-11-29 · Minor · Bug · The execute_sql hypopg reset depends on the SQL text

`hypopgResetOptions` in `src/sql/extension-utils.ts` gives `execute_sql` the `hypopg_reset()` cleanup only when the SQL contains `hypopg` or a Unicode-escaped identifier (`U&"`) and the extension is installed before the call. That covers restricted mode, where hypopg functions are called by name, except through a view whose definition calls one. In unrestricted mode a function that wraps `hypopg_create_index`, or a `CREATE EXTENSION hypopg` in the same call, escapes it and leaves hypothetical indexes on the pooled connection; the leading reset in `generateExplainPlanWithHypotheticalIndexes` keeps `explain_query` safe, but a plain `EXPLAIN` on that connection is not. The reset also fails, logging an ERROR and closing the connection, when `hypopg_reset` does not resolve on the connection's `search_path` (the extension in another schema, or dropped by the call); the explain path shares that. A driver hook that checks `to_regproc('hypopg_reset')` on the same connection and calls it schema-qualified would close both.

## 2026-11-29 · Minor · Bug · `hypopg_reset()` may leave real indexes hidden

`hypopg_hide_index` and `hypopg_unhide_index` are allowlisted, so `execute_sql` can hide a real index from the planner on its connection. The `hypopg_reset()` cleanup that `execute_sql` and the explain tool run is believed to drop only hypothetical indexes, not the hidden list, which `hypopg_unhide_all_indexes()` clears; not verified against the hypopg version the tests build. If so, a hidden index stays hidden on the pooled connection, and later plans and the index advisor ignore an index that exists. Check it with an integration test, and if it holds, run `hypopg_unhide_all_indexes()` in the cleanup too (allowlisting it).

## 2026-11-29 · Minor · Bug · A failed array-type lookup can still follow a COMMIT the SQL issued itself

In unrestricted mode, SQL that ends its own transaction (`COMMIT; SELECT ...`) has its later statements and the array-type lookup (`decodeArrayColumns`, run as `executeTable`'s transform in `src/sql/sql-driver.ts`) run outside the call's transaction, so a cancelled or timed-out lookup returns `isError` after a committed write. Remedy idea: report such a failure as the undecoded result with a warning when the transaction is no longer open. `pg` exposes no flag for that; a `SELECT txid_current_if_assigned()` or tracking the `ReadyForQuery` status would be needed.

## 2026-11-29 · Minor · Refactor · One transaction primitive on SqlExecutor

`executeTable`'s `transform` (`TableOptions` in `src/sql/sql-driver.ts`) is a one-caller hook for "run more queries in the call's transaction". A `SqlExecutor.transaction(fn, forceReadonly?, options?)` that hands `fn` the client-bound executor (wrapped in a `SafeSqlDriver` in restricted mode) would make `executeResultSet`/`executeTable` one-liners over it, let `execute_sql` call `decodeArrayColumns` itself, and remove `TableOptions`. The call's own statement would then be validated after `BEGIN` too (the transform's queries already are). The positional `forceReadonly` argument can go at the same time: `SafeSqlDriver` and `ClientExecutor` ignore it, read-only tools get a read-only `SqlDriver` through `registry.use(..., { readOnly })`, and no production caller passes `true`.

## 2026-11-29 · Minor · Refactor · Transform failures are classified by error identity

`SqlDriver.executeTable` in `src/sql/sql-driver.ts` decides whether a failed `transform` lost the connection by asking `ClientExecutor.threw(error)`, which looks the error object up in a `WeakSet` of what the client threw; `failureKind` and `mapExecutionError` then special-case `TransformError`. This holds only while the client's error object reaches the transform's `catch` unchanged: a transform or wrapper that rethrows it as a new error with `{ cause }` turns a lost socket into a kept connection and a pool marked reachable, and no test pins it. Either record the client's last failure on `ClientExecutor` and give `TransformError` a precomputed failure kind, or wrap what a `ClientLike` throws that is neither a `pg.DatabaseError` nor a cancellation in a `ConnectionLostError` at checkout, so `failureKind` is purely type-based (this fits "One transaction primitive on SqlExecutor").

## 2026-11-29 · Minor · Refactor · The restricted-mode rule checks read raw parse-tree JSON

`QueryValidator` in `src/sql/query-validator.ts` walks the tree through `classifyField` (`src/sql/pg-ast.ts`), but the rule checks it calls (`nameParts`, `stringConstant`, `constantStringArgument`, `checkExplain`) still decode their nodes from raw JSON with `asWrappedNode` and `isJsonObject`. The walk and the rules therefore read the tree two ways. Port them to `AstNode` accessors, but not naively: `nameParts` throws on a name part that is not a `String` node, while `nodes()` and `strings()` drop such parts silently, so a direct port would loosen a restricted-mode check.

## 2026-11-29 · Minor · Bug · The advisor's table size ignores the table's schema

`getTableSize` in `src/index/index-opt-base.ts` looks up `to_regclass` with the bare `relname` the column collectors return (`DatabaseTuningAdvisor` in `src/index/dta-calc.ts`), so a workload table outside the connection's `search_path`, or a schema-qualified one that shares its name with another table, gets NULL or the wrong table's size. The advisor then falls back to the row-count estimate or the 10 MB default. Carry the schema through the collectors to the size lookup. `STATS_QUERY` in `src/sql/bind-params.ts` filters `pg_stats` by table name only, so with two schemas holding the same table name an arbitrary one's statistics and type are used.

## 2026-11-29 · Minor · Refactor · Bind parameters from the parse tree instead of regexes

`SqlBindParams` (`src/sql/bind-params.ts`) parses the query but binds `$n` by regex over the text (identifier classes, escaping, clause scanning, case folding). A visitor over `ParamRef` nodes (with `location`, a UTF-8 byte offset to map to a string index) and their `A_Expr`/`BETWEEN`/`IN` parents would give table, column and operator per parameter, delete the regex layer, and fix `IN ($1, $2)`, whose parameters never match a column today (`precedingContext` cuts at `(` and `,`) and always get a generic value.

## 2026-11-29 · Minor · Tests · SqlBindParams tests spy on its internals

The `replace parameters` tests in `tests/unit/index/dta-calc.test.ts` spy on `extractStmtColumns`/`identifyParameterColumn`/`getColumnStatistics` and hand-build `ColumnStats`; move them to `tests/unit/sql/bind-params.test.ts` on the `statsDriver` seam and make those methods private.

## 2026-11-29 · Minor · Bug · Target-list aliases are shared across query levels

The target-list alias map of `ColumnWalk` (`src/sql/column-collector.ts`) is keyed by name only for the whole statement, so in `SELECT a AS x FROM t WHERE k IN (SELECT b AS x FROM u) ORDER BY x` the inner `x` overwrites the outer before ORDER BY, and the condition columns drop `a`. Any subquery walked before a clause has its aliases recorded first: a select-list subquery's before the outer WHERE (`SELECT a, (SELECT max(b) AS a FROM u) FROM t WHERE a = 1` loses `t.a` as a condition), a FROM subquery's before the outer HAVING and ORDER BY (`SELECT * FROM (SELECT a AS x FROM t) s ORDER BY x`). Keying aliases by the level that defines them also removes the ORDER BY special case and `aliasNamed` in `ColumnWalk`, and the step that expands an alias without recording it as used.

## 2026-11-29 · Minor · Bug · Unqualified outer columns in a correlated subquery are dropped

An unqualified column inside a subquery gets only the subquery's tables as candidates, so an outer column referenced without a qualifier is lost.

## 2026-11-29 · Minor · Bug · A scope's tables include those of its FROM subqueries

`scopeOf` walks FROM items with the unbounded `TableAliasVisitor`, so `FROM (SELECT … FROM inner_t) d JOIN t` lists `inner_t` as a candidate for outer unqualified columns, and a nested WITH's names apply to every RangeVar visited later in that walk. Remedy: replace `TableAliasVisitor` with a function over the FROM items that stops at `RangeSubselect` and `SelectStmt`; it is the last `Visitor` subclass, so `Visitor` could go too.

## 2026-11-29 · Minor · Bug · The catalog column lookup keys tables by bare name

Collectors drop the schema, so two tables of the same name in different schemas are conflated, and a table outside `search_path` is unknown to `CatalogColumns` (handled only by the single-candidate fallback).

## 2026-11-30 · Minor · Security · Restricted mode does not check casts to user-defined types or domain constraints

A cast to a user-defined type runs its input function, a domain cast runs its CHECK expressions, and a user-defined cast runs its cast function; none of these goes through the allowlists, because the validator in `src/sql/query-validator.ts` sees only the `TypeCast` node. Attribute notation reaches the same casts without one: Postgres runs `(x).t` as `x::t` for a type `t` (on PG 16 `SELECT ('1').int4` returns 1), and the attribute precheck in `src/sql/shadow-check.ts` looks only at `pg_proc`, so a fix that checks `TypeCast` nodes alone misses it. Options: refuse casts to types outside `pg_catalog`, or extend the shadow precheck to cast and type names. `TABLESAMPLE` is a similar path: its method name (`RangeTableSample`, on the node allowlist) resolves through `search_path` to a `tsm_handler` function, though creating one needs a C function and so a superuser.

## 2026-11-30 · Minor · Security · DDL between the shadow check and the query is not seen

The precheck (`shadowPrecheck` in `src/sql/shadow-check.ts`, run by `ClientExecutor` in `src/sql/sql-driver.ts`) reads the catalogs before the query in the same transaction, but catalog lookups for name resolution use the latest committed state, not the transaction snapshot, so a function or operator committed in between is resolved without being checked. The window is narrow and needs concurrent DDL rights.

## 2026-11-30 · Minor · Performance · The shadow precheck adds a round trip to every restricted statement

`SafeSqlDriver` in `src/sql/safe-sql.ts` sends `shadowPrecheck` (`src/sql/shadow-check.ts`) before every restricted statement, including each internal query of the health checks and every `EXPLAIN` the index advisor sends, and again for each query an `executeTable` transform sends through its nested `SafeSqlDriver`. The operator list always holds the implicit comparison set, so it never skips. Remembering the names already cleared on the call's `ClientExecutor` (`src/sql/sql-driver.ts`) for the rest of its transaction would remove the repeats.

## 2026-11-30 · Minor · Security · Restricted mode allows NOTIFY

`NotifyStmt` is on the statement and node allowlists in `src/sql/allowlists.ts`, and Postgres allows `NOTIFY` in a read-only transaction, so an agent in restricted mode can send a notification on any channel to sessions that `LISTEN` on it. It is harmless unless an application acts on notifications. Remove it from the allowlists unless a tool needs it.

## 2026-11-30 · Minor · Bug · A target-list alias named after a column hides that column

`ColumnWalk.columnRef` (`src/sql/column-collector.ts`) skips every single-name reference that matches a target-list alias, in any clause, so `SELECT lower(name) AS name FROM users` and `SELECT id AS id FROM t WHERE id = 1` never record `name` or `id` as used or as a condition, and the advisor cannot propose an index on them. Postgres resolves such a name as the input column everywhere except ORDER BY (and GROUP BY when no column matches); only those clauses should treat it as an alias.

## 2026-11-30 · Minor · Bug · A non-LATERAL FROM subquery resolves qualifiers against its sibling FROM items

`ColumnWalk.select` (`src/sql/column-collector.ts`) walks a FROM subquery with the enclosing level's scope on the chain, so a qualifier inside it can resolve to a sibling FROM item: in `SELECT (SELECT 1 FROM (SELECT t.f FROM v) z, u t) FROM t`, `t.f` is credited to `u`. Postgres lets only a LATERAL subquery see its siblings; a non-LATERAL one should see the levels around the FROM but not the FROM itself.

## 2026-11-30 · Minor · Bug · A WITH on a data-modifying statement is invisible to its SELECT

The `WithClause` branch of `ColumnWalk.walk` (`src/sql/column-collector.ts`) adds the CTE names only to the levels of the CTE bodies, so in `WITH c AS (...) INSERT INTO t SELECT x FROM c` the SELECT is walked with no CTE names visible and `c` counts as a table. A WITH on an INSERT, UPDATE, DELETE or MERGE should make its names visible to the whole statement.

## 2026-11-30 · Major · Bug · Unrestricted calls leave session state on pooled connections

`DbConnPool` (`src/sql/sql-driver.ts`) returns a connection to the pool after an unrestricted call without resetting it; the only cleanup is `hypopg_reset()`, and only when the SQL names a hypopg function. A `SET` (`search_path`, `role`, and `statement_timeout` when no timeout is configured), a temporary table, a prepared statement, a `LISTEN` or a session advisory lock left by one `execute_sql` call therefore changes or blocks later calls, other tools included, that get the same connection. In restricted mode only a `PREPARE` outlives the call, and a later `PREPARE` of the same name then fails. Upstream fixed this in [crystaldba/postgres-mcp#247](https://github.com/crystaldba/postgres-mcp/pull/247) by running `DISCARD ALL` outside a transaction and then, when HypoPG is installed, a schema-qualified `hypopg_reset()` on every returned connection. The same would work here: `sessionSettings` applies the server's own settings again before every call, so a `DISCARD ALL` on release loses nothing. It cannot go through the `cleanup` option, which runs inside a transaction. A reset on every release, guarded as "The execute_sql hypopg reset depends on the SQL text" describes, would also resolve that entry.

## 2026-11-30 · Major · Bug · The advisor's greedy pick depends on candidate order

The greedy search in `DatabaseTuningAdvisor` (`src/index/dta-calc.ts`) accepts a candidate only when its objective is below both the current configuration's and the best candidate's so far in the round, and its time improvement strictly exceeds that candidate's (`testObjective < bestObjective && timeImprovement > bestTimeImprovement`). Once a smaller index is picked, its objective becomes the bar, so a later candidate with a larger time improvement but a larger index is rejected. On equal improvement the first candidate wins rather than the smaller index, and candidates are visited in generation order. The result is stable for a given workload but changes with the order of its queries and can miss the better index. Upstream fixed the same logic in [crystaldba/postgres-mcp#261](https://github.com/crystaldba/postgres-mcp/pull/261): candidates are visited in sorted order, a pick must improve on the current configuration, and ties go to the lower objective.

## 2026-11-30 · Minor · Bug · Advisor candidates can lead with an ORDER BY-only column

`generateCandidates` in `src/index/dta-calc.ts` generates each column set once, in the order `countColumnUsage` first met the columns in the query walk (`src/sql/column-collector.ts`), ORDER BY columns included. When a sort column is met before a filter column, `(sort_col, filter_col)` is the only candidate for that set, so the order that serves the filter is never evaluated. Upstream's [crystaldba/postgres-mcp#261](https://github.com/crystaldba/postgres-mcp/pull/261) puts WHERE, JOIN and HAVING columns first, ORDER BY-only columns last, then orders by name.

## 2026-11-30 · Minor · Tests · The test image builds HypoPG from its default branch

`tests/Dockerfile.postgres-hypopg` clones HypoPG's default branch, so a HypoPG change can break or change the integration tests with no change here. Pin it to a release tag, as upstream did in [crystaldba/postgres-mcp#262](https://github.com/crystaldba/postgres-mcp/pull/262).

## 2026-11-30 · Minor · Feature · Restricted mode rejects AT TIME ZONE and timezone()

`timezone` is not on the function allowlist (`src/sql/allowlists.ts`), and the parser turns `x AT TIME ZONE z` and `x AT LOCAL` into calls to `pg_catalog.timezone`, so restricted mode refuses all three, a common way to read timestamps. Upstream added `timezone` in [crystaldba/postgres-mcp#209](https://github.com/crystaldba/postgres-mcp/pull/209). Adding it is an allowlist decision with its reason in a comment.

## 2026-11-30 · Minor · Security · The column exemption lets a function-alias scalar call a function off the allowlist

The attribute arm of `shadowPrecheck` (`src/sql/shadow-check.ts`) lets an attribute name through when any permanent relation in the database has a column of that name, because the parser cannot tell which relation a reference means. For a function in FROM that returns a scalar, no relation is involved: if some table has a column named `pg_terminate_backend`, `SELECT x.pg_terminate_backend FROM CAST(12345 AS int) AS x` passes the precheck and Postgres runs `pg_terminate_backend(12345)`. It needs a column of a permanent relation, the catalogs included, named after a one-argument function off the allowlist; in the stock catalogs only `name` and `oid` qualify and are harmless, so the exposure comes from application tables. Upstream's [crystaldba/postgres-mcp#268](https://github.com/crystaldba/postgres-mcp/pull/268) checks qualified column names against the function catalog alone whenever a function appears in FROM; dropping the exemption for a query with a `RangeFunction` would do the same here.
