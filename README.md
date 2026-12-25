# postgres-mcp

[![npm version](https://img.shields.io/npm/v/@zaggino/postgres-mcp)](https://www.npmjs.com/package/@zaggino/postgres-mcp)
[![CI](https://github.com/zaggino/postgres-mcp/actions/workflows/build.yml/badge.svg)](https://github.com/zaggino/postgres-mcp/actions/workflows/build.yml)

A Postgres MCP server with index tuning, explain plans, health checks, and safe SQL execution.

> This is a fork of [crystaldba/postgres-mcp](https://github.com/crystaldba/postgres-mcp) (Postgres MCP Pro), rewritten in TypeScript and published on npm as [`@zaggino/postgres-mcp`](https://www.npmjs.com/package/@zaggino/postgres-mcp). Credit for the design, the index tuning approach and the original implementation goes to Crystal DBA. The fork no longer tracks upstream and fixes inherited defects as it finds them. See [Differences from upstream](docs/upstream.md) for what changed.

## Overview

postgres-mcp is a Model Context Protocol (MCP) server for working with a Postgres database from an AI agent, from initial coding through testing and deployment to production tuning and maintenance.

Features:

- **Database health**: analyze index health, connection utilization, buffer cache, vacuum health, sequence limits, replication lag, and more.
- **Index tuning**: search for the best set of indexes for your workload with a greedy search adapted from an industrial index advisor.
- **Query plans**: review EXPLAIN plans and simulate the effect of hypothetical indexes.
- **Schema information**: list schemas, objects, and object details so the agent can write correct SQL.
- **Safe SQL execution**: configurable access control, including a read-only mode with SQL parsing, for both development and production.

The server supports the stdio and streamable HTTP [transports](https://modelcontextprotocol.io/specification/latest/basic/transports).

## Quick Start

### Prerequisites

1. Access credentials for your database. You can check them with `psql` or a GUI tool such as [pgAdmin](https://www.pgadmin.org/).
2. Node.js 26 or higher.
3. PostgreSQL 15 to 19.
4. A direct or session-mode connection to Postgres, not a transaction-mode pooler such as PgBouncer: session settings and hypothetical indexes need the same backend for the whole call.

### Run the server

Name each database with a `--database` flag. Its [Postgres connection URI](https://www.postgresql.org/docs/current/libpq-connect.html#LIBPQ-CONNSTRING-URIS) is read from the environment variable `MCP_<NAME>_DATABASE_URI` (name uppercased, `-` replaced by `_`), so `--database=app` reads `MCP_APP_DATABASE_URI`. The database name in a connection URI is percent-decoded, so `/a%2Fb` names the database `a/b`.

```bash
MCP_APP_DATABASE_URI="postgresql://user:pass@host:5432/db" \
  npx -y @zaggino/postgres-mcp --database=app
```

To run from source instead:

```bash
git clone https://github.com/zaggino/postgres-mcp.git
cd postgres-mcp
pnpm install && pnpm build
MCP_APP_DATABASE_URI="postgresql://user:pass@host:5432/db" \
  node dist/index.js --database=app
```

Or pass `--config=/path/to/postgres-mcp.config.jsonc` to use a [config file](#multiple-databases) instead. `--database` and `--config` are mutually exclusive, and one of them is required.

### Configure your AI assistant

A single `mcpServers` entry serves every database, so the client carries one tool list in its context however many databases you use; the agent picks the database with the `database` argument of each tool.

**Claude Code.** Add the server from the command line:

```bash
claude mcp add postgres -e MCP_APP_DATABASE_URI="postgresql://user:pass@host:5432/db" \
  -- npx -y @zaggino/postgres-mcp --database=app
```

Or copy [.mcp.example.json](.mcp.example.json) to `.mcp.json` in your project root. It serves the databases `app` and `analytics` and reads their URIs from the `MCP_APP_DATABASE_URI` and `MCP_ANALYTICS_DATABASE_URI` environment variables of the shell that starts Claude Code, so no credentials are stored in the file. To use a config file instead, copy [.mcp.config-example.json](.mcp.config-example.json) and point `--config` at your file (see [Multiple databases](#multiple-databases)).

**Codex.** Add the server to `~/.codex/config.toml`:

```toml
[mcp_servers.postgres]
command = "npx"
args = ["-y", "@zaggino/postgres-mcp", "--database=app"]

[mcp_servers.postgres.env]
MCP_APP_DATABASE_URI = "postgresql://username:password@localhost:5432/dbname"
```

To run a clone instead (see [Run the server](#run-the-server)), use `node` as the command and the path of its `dist/index.js` in place of `"-y", "@zaggino/postgres-mcp"`.

### Access modes

- **Restricted**: the default mode. SQL is parsed and checked against allowlists, runs in a read-only transaction, and each statement is limited to 30 seconds by default. Views, policies, a table's index expressions, CHECKs and generated columns, and the domains, casts and extension functions a superuser or a [trusted role](#protected-sql-execution) owns are trusted, so restricted mode is only as safe as the roles that own the views and tables it reads. See [Protected SQL execution](#protected-sql-execution).
- **Unrestricted**: full read/write access to data and schema. Suitable for development.

Select the mode with `--access-mode=restricted` (the default) or `--access-mode=unrestricted`.

Postgres cancels any statement that runs longer than `--statement-timeout` seconds (default 30 in restricted mode, none in unrestricted mode; `0` disables it). Postgres enforces the limit itself (`SET statement_timeout` on the connection before each call), so a statement is stopped even if the server stops waiting for it. In unrestricted mode, SQL can change `statement_timeout` itself. Cancelling a tool call from the client cancels its running statement. In unrestricted mode the `cancel_query` tool lets the agent do the same: called without arguments it lists the session's running calls, and with a `call_id` it cancels that call. This only helps when the client can make a call while another is running, or has given up waiting for one.

## Multiple databases

One server process serves every database you name. Every tool except `list_databases` (and `cancel_query` in unrestricted mode) takes a required `database` argument, and the server's instructions tell the client so. The instructions also state the access mode and its timeout, how to tell server failures from Postgres errors, how to diagnose a failure, and where to report problems with the server. `list_databases` returns:

```
{ cli?: [Database], config?: [Database], servers?: [{ server, prefix?, error?, databases: [Database] }] }
Database = name | { database, state, idle_seconds_left?, error?, last_error? }
```

- Databases are grouped by where they come from: `--database` flags (`cli`), the config file's `databases` (`config`), or discovery on a config `server`. An empty `cli` or `config` group is left out, a server with nothing discovered keeps `databases: []`, and each group is sorted by name.
- A database whose pool is closed and that has no error is listed by its name alone. Otherwise it is an object: `state` is `open`, `closed` or `error`, and `idle_seconds_left` is the time until an open pool closes (absent while a call is running, and when `idleMinutes` is `0`).
- `error` is a configuration problem that keeps the database from being used; `last_error` is why the last call could not reach the database (password masked), and disappears once a call reaches it.
- `servers[].server` is the server's `host:port` only (no user name, password or query parameters); `prefix` is present when the server sets one; `error` reports a failed discovery. A discovered name that a `cli` or `config` database also uses is listed there only.

### Config file

`--config FILE` reads a JSONC file (JSON with `//` and `/* */` comments and trailing commas; plain JSON works too); see [postgres-mcp.config.example.jsonc](postgres-mcp.config.example.jsonc). Unknown keys are rejected, every key is optional, but at least one database or server is required.

| Key                       | Default                           | Description                                                                                                                                                 |
| ------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accessMode`              | `restricted`                      | `unrestricted` or `restricted`. `--access-mode` wins.                                                                                                       |
| `idleMinutes`             | `10`                              | Minutes without a call in flight before a pool closes; `0` never closes; at most 35791 (the longest timer Node accepts). `--idle-minutes` wins.             |
| `statementTimeoutSeconds` | `30` restricted, `0` unrestricted | Seconds after which Postgres cancels a statement; `0` means none; at most 2147483. `--statement-timeout` wins.                                              |
| `trustedRoles`            | managed services' admin roles     | Roles whose members' extension functions, domains and casts restricted mode trusts like a superuser's; `[]` trusts superusers only. `--trusted-roles` wins. |
| `databases`               | none                              | Map of database name to `{ "uri": ... }`. Names are free-form strings.                                                                                      |
| `servers[].uri`           | required                          | A `postgres://` or `postgresql://` URL of a server whose databases are discovered; port and database are optional.                                          |
| `servers[].prefix`        | `""`                              | Prepended to each discovered database name.                                                                                                                 |
| `servers[].include`       | `["*"]`                           | Globs of database names to keep.                                                                                                                            |
| `servers[].exclude`       | `[]`                              | Globs of database names to drop.                                                                                                                            |

Globs support `*` and `?` only and are matched against the whole database name (before the prefix). Discovery lists `pg_database` entries that allow connections and are not templates. It connects with the server URI, defaulting the port to `5432` and, when the URI names no database, the database to `postgres` (not the user name, as `pg` would), so `postgresql://user:password@host` is enough; `PGPORT` and `PGDATABASE` are not consulted for server URIs. A discovered database is reached with the server URI whose path is replaced by the database name, so discovery needs a URL-form server URI: key/value DSNs and a `dbname=` query parameter are not supported.

If the same name is found on more than one server, calls to it fail until you set distinct `prefix` values. An explicitly named database wins over a discovered one with the same name.

### URIs and environment variables

A `uri` is either a literal URI or contains `${VAR}` references that are expanded from the environment. The config file lives outside the repository, so literal URIs with passwords are fine there; use `${VAR}` when the file is shared. An unset or empty variable counts as unset. It does not stop the server: the entry reports `environment variable VAR is not set` when called and in `list_databases`. A literal server `uri` that is not a postgres URL fails at startup (`invalid config: servers.N.uri: ...`); one that comes from a `${VAR}` does not stop the server and shows its error in `servers[].error`.

The server reads variables from its own environment. Claude Code passes its environment to the server. Clients that do not pass their environment need an `env` block in their config; alternatively load a file with Node: `node --env-file=/path/.env dist/index.js ...`.

Treat a config file like code you run: `${VAR}` can read any variable of the server's environment and send it to the host the file names. Only point `--config` at files you trust.

### Lifecycle

Pools open on the first call to a database, and the server makes no connection at startup. A pool closes after `idleMinutes` with no call in flight, and reopens on the next call. A name that rediscovery moves to another server gets a new pool; the old one closes once its calls finish. Discovery runs lazily, on every `list_databases` call and on a call to a name that is not known, unless a discovery in the last 30 seconds succeeded on every server with a usable `uri`: then an unknown name fails at once, and `list_databases` finds a database created since. A failed run keeps the previous result, and the error for an unknown name says which servers failed. In restricted mode the discovery query is checked and run read-only like any other. A discovered database named `.` or `..`, which a connection URL cannot carry, is listed as an error and cannot be used.

## Transports

| Transport       | Flags                                                                       | Endpoint                  |
| --------------- | --------------------------------------------------------------------------- | ------------------------- |
| stdio (default) | `--transport=stdio`                                                         | standard input and output |
| Streamable HTTP | `--transport=streamable-http --streamable-http-host --streamable-http-port` | `/mcp`                    |

The streamable HTTP transport lets several MCP clients share one server. For example:

```bash
MCP_APP_DATABASE_URI=postgresql://username:password@localhost:5432/dbname \
  npx -y @zaggino/postgres-mcp --database=app --access-mode=unrestricted --transport=streamable-http
```

Then point the client at it. In Claude Code's `.mcp.json`:

```json
{
  "mcpServers": {
    "postgres": {
      "type": "http",
      "url": "http://localhost:8000/mcp"
    }
  }
}
```

In Codex's `~/.codex/config.toml`:

```toml
[mcp_servers.postgres]
url = "http://localhost:8000/mcp"
```

The HTTP transport checks every request, on any path, and answers 403 when it fails:

- `Host` must be on the allow-list. On a loopback bind (`localhost`, `127.0.0.1`, `::1`) that is those three names with the bound port plus whatever `--allowed-hosts` adds. On any other bind it is `--allowed-hosts` alone, and the server refuses to start without it; pass `--allowed-hosts='*'` to accept any Host (`*` cannot be mixed with other entries). An entry without a port matches that hostname on any port; matching ignores case. Entries are checked at startup: no scheme or path, and IPv6 addresses in brackets (`[::1]:8000`).
- `Origin`, when the request has one, must be on the allow-list: `http://localhost:<port>`, `http://127.0.0.1:<port>` and `http://[::1]:<port>` on a loopback bind, plus whatever `--allowed-origins` adds; on any other bind `--allowed-origins` alone. `--allowed-origins='*'` accepts any Origin. Each entry must be exactly `scheme://host[:port]`, with no path or trailing slash. Requests without an `Origin` header (non-browser clients) are not checked.

A 403 is sent as `text/plain` with `X-Content-Type-Options: nosniff`.

The HTTP transport holds at most `--max-sessions` sessions (default 100) and answers 503 `Too many sessions` to a new `initialize` beyond that. A session with no request for `--session-idle-minutes` (default 30, `0` never) is closed, and its id then gets 404. The timer does not run while a request for the session is in flight, and starts afresh when the last one ends: a tool call longer than the idle time keeps its session, and so does an open `GET` stream, so a listening client is not closed. The session cap bounds memory; it is not a security control, since anyone who passes the `Host` check can occupy the sessions.

There is no authentication. A server bound to a non-loopback address logs a warning at startup saying so; put it behind something that authenticates.

## CLI reference

```
postgres-mcp [options] (--database NAME ... | --config FILE)
```

| Option                   | Default       | Description                                                                                                                                                               |
| ------------------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--database`             | none          | Database to serve; repeatable. URI from `MCP_<NAME>_DATABASE_URI`. Exclusive with `--config`.                                                                             |
| `--config`               | none          | JSONC [config file](#config-file). Exclusive with `--database`.                                                                                                           |
| `--idle-minutes`         | `10`          | Close a database's pool after this many idle minutes; `0` never closes; max 35791.                                                                                        |
| `--statement-timeout`    | `30` / `0`    | Seconds after which Postgres cancels a statement: `30` in restricted mode, `0` (none) in unrestricted mode; max 2147483.                                                  |
| `--trusted-roles`        | see below     | Comma-separated roles whose members' extension functions, domains and casts restricted mode trusts like a superuser's; empty (`--trusted-roles=`) trusts superusers only. |
| `--access-mode`          | `restricted`  | `unrestricted` or `restricted`.                                                                                                                                           |
| `--transport`            | `stdio`       | `stdio` or `streamable-http`.                                                                                                                                             |
| `--streamable-http-host` | `localhost`   | Host to bind the streamable HTTP server to.                                                                                                                               |
| `--streamable-http-port` | `8000`        | Port of the streamable HTTP server.                                                                                                                                       |
| `--allowed-hosts`        | loopback only | Comma-separated `Host` values to accept, added to loopback on a loopback bind; required on a non-loopback bind; `*` accepts any.                                          |
| `--allowed-origins`      | loopback only | Comma-separated `Origin` values (`scheme://host[:port]`) to accept, added to loopback on a loopback bind; `*` accepts any.                                                |
| `--max-sessions`         | `100`         | Most concurrent HTTP sessions; further ones get 503.                                                                                                                      |
| `--session-idle-minutes` | `30`          | Close an HTTP session after this many minutes without a request; `0` never; max 35791.                                                                                    |
| `-h`, `--help`           |               | Show help.                                                                                                                                                                |

Environment variables:

| Variable                  | Description                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------------- |
| `MCP_<NAME>_DATABASE_URI` | Connection URL of the database given with `--database=<name>` (name uppercased, `-` becomes `_`). |

## Postgres extension installation (optional)

Index tuning and workload analysis need the `pg_stat_statements` and `hypopg` extensions on your database.

- `pg_stat_statements` records query execution statistics, which lets the server find slow or resource-heavy queries.
- `hypopg` lets the server simulate the Postgres query planner after adding indexes.

### Cloud-managed Postgres (AWS RDS, Azure, Google Cloud SQL)

Both extensions are normally available already. Run `CREATE EXTENSION` with a sufficiently privileged role:

```sql
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
CREATE EXTENSION IF NOT EXISTS hypopg;
```

### Self-managed Postgres

Before creating `pg_stat_statements`, list it in `shared_preload_libraries` in the Postgres configuration file. `hypopg` does not ship with Postgres, so you may need to install it with your package manager first. `tests/Dockerfile.postgres-hypopg` shows one way to build an image that has it.

## Usage examples

Check database health:

> Check the health of my database and identify any issues.

Analyze slow queries:

> What are the slowest queries in my database? And how can I speed them up?

Get recommendations:

> My app is slow. How can I make it faster?

Generate index recommendations:

> Analyze my database workload and suggest indexes to improve performance.

Optimize a specific query:

> Help me optimize this query: SELECT \* FROM orders JOIN customers ON orders.customer_id = customers.id WHERE orders.created_at > '2023-01-01';

## MCP server API

The server provides its functionality through [MCP tools](https://modelcontextprotocol.io/specification/latest/server/tools) only, because tool support is widespread across MCP clients. Some other Postgres MCP servers, such as the [reference Postgres MCP server](https://github.com/modelcontextprotocol/servers-archived/tree/main/src/postgres), expose schema information as [MCP resources](https://modelcontextprotocol.io/specification/latest/server/resources).

Every tool except `list_databases` and `cancel_query` takes a required `database` argument, the name of the database to run against.

| Tool name                  | Description                                                                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_databases`           | Lists the databases the server can reach with their connection state, and the servers it discovers databases on.                                  |
| `list_schemas`             | Lists all schemas in the database.                                                                                                                |
| `list_objects`             | Lists objects (tables, views, sequences, extensions) in a schema.                                                                                 |
| `get_object_details`       | Shows details of one object, for example a table's columns, constraints and indexes.                                                              |
| `execute_sql`              | Executes SQL. In restricted mode only read-only statements are accepted. `VACUUM`, `CREATE INDEX CONCURRENTLY` and similar must be sent alone.    |
| `explain_query`            | Gets the execution plan for a query and its cost estimates. With hypothetical indexes, compares the current plan with the plan after adding them. |
| `get_top_queries`          | Reports the slowest or most resource-intensive queries using `pg_stat_statements`. `sort_by` is `total_time`, `mean_time` or `resources`.         |
| `analyze_workload_indexes` | Analyzes the workload for resource-intensive queries and recommends indexes. Writes need unrestricted mode.                                       |
| `analyze_query_indexes`    | Analyzes a list of up to 10 SQL queries and recommends indexes. Writes need unrestricted mode.                                                    |
| `analyze_db_health`        | Runs health checks: index, connection, constraint, buffer cache, sequence, vacuum, and replication health.                                        |
| `cancel_query`             | Unrestricted mode only. Lists this session's running tool calls, or cancels one by `call_id`.                                                     |

## Related projects

- [Postgres MCP Pro](https://github.com/crystaldba/postgres-mcp). The original Python server by Crystal DBA that this project is a TypeScript fork of.
- [PgHero](https://github.com/ankane/pghero). A performance dashboard for Postgres. The health checks here are adapted from it.
- [Dexter](https://github.com/ankane/dexter). An automatic indexer for Postgres that also tests hypothetical indexes.

## Issues and contributions

Open an [issue](https://github.com/zaggino/postgres-mcp/issues) or a [pull request](https://github.com/zaggino/postgres-mcp/pulls). Known follow-ups are listed in [docs/TODO.md](docs/TODO.md). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Technical notes

This section describes the technical considerations behind the design.

### Index tuning

Missing indexes are one of the most common causes of database performance problems. Indexes let Postgres locate data quickly. On small tables they make little difference, but as data grows the gap between a table scan and an index lookup becomes significant (typically _O_(_n_) vs _O_(_log_ _n_), more if joins on multiple tables are involved).

Index recommendations are generated in several stages:

1. _Identify SQL queries in need of tuning_.
   If you know a specific query is slow you can provide it. The server can also analyze the workload to find tuning targets, using the `pg_stat_statements` extension, which records the runtime and resource consumption of each query.

   A query is a candidate if it is a top resource consumer, either per execution or in aggregate. Execution time is used as a proxy for cumulative resource consumption. `analyze_workload_indexes` focuses on slow queries, using the mean time per execution with thresholds for execution count and mean execution time. Agents may also call `get_top_queries`, which accepts a parameter for mean vs. total execution time, then pass those queries to `analyze_query_indexes`.

   Both tools also analyze UPDATE, DELETE, MERGE and INSERT ... SELECT in unrestricted mode. Restricted mode refuses to explain a write, so it lists writes in `skipped_queries`. The reported costs leave out the upkeep an index adds to writes.

   Index tuning systems often use "workload compression" to produce a representative subset of queries. This server does a limited form of it by normalizing queries so that those generated from the same template appear as one. Each query is weighted equally, a simplification that works when the benefits of indexing are large.

2. _Generate candidate indexes_.
   The SQL is parsed and columns used in filters, joins, grouping or sorting are identified.

   All possible indexes would need combinations of these columns, because Postgres supports [multicolumn indexes](https://www.postgresql.org/docs/current/indexes-multicolumn.html). The present implementation includes only one permutation of each multicolumn index to reduce the search space, because permutations often have equivalent performance.

3. _Search for the optimal index configuration_.
   The goal is the combination of indexes that best balances performance benefit against the cost of storing and maintaining them. The performance improvement is estimated with the "what if?" capabilities of the `hypopg` extension, which simulates how the Postgres optimizer would execute a query after the indexes are added, using the actual Postgres cost model.

   Planning a query generally needs the parameter values used in it, but query normalization removes constants and bind variables are not available. To address this, the server produces realistic constants by sampling table statistics. Postgres 16 added [generic explain plans](https://www.postgresql.org/docs/current/sql-explain.html), but they have limitations, for example around `LIKE` clauses.

   Search strategy matters because evaluating all index combinations is feasible only in simple situations. Adapting Microsoft's Anytime algorithm, the server uses a greedy search: find the best one-index solution, then the best index to add to it for a two-index solution, and so on. The search ends when the time budget is used up or a round fails to produce gains above the minimum improvement threshold of 10%.

4. _Cost-benefit analysis_.
   When one alternative performs better and another needs less space, the choice is framed as selecting a point along the [Pareto front](https://en.wikipedia.org/wiki/Pareto_front). The server takes a storage budget (`max_index_size_mb`), and also compares changes in relative terms: by default the change in the log (base 10) of the performance improvement must be 2x the difference in the log of the space cost. That allows a 10x increase in space for a 100x performance improvement.

The implementation is most closely related to the [Anytime Algorithm](https://www.microsoft.com/en-us/research/wp-content/uploads/2020/06/Anytime-Algorithm-of-Database-Tuning-Advisor-for-Microsoft-SQL-Server.pdf) in Microsoft SQL Server. Compared with [Dexter](https://github.com/ankane/dexter), it searches a larger space and uses different heuristics, which gives better solutions at the cost of longer runtime.

The result shows the work done in each round of the search, including a comparison of the query plans before and after each index. This gives the LLM context for responding to the recommendations.

### Database health

Health checks identify tuning opportunities and maintenance needs before they become critical. They are adapted from [PgHero](https://github.com/ankane/pghero).

- _Index health_. Looks for unused indexes, duplicate indexes, and bloated indexes. Autovacuum marks index entries that point to dead tuples as reusable but does not compact index pages, so eventually pages may contain few live references.
- _Buffer cache hit rate_. Measures the proportion of reads served from the buffer cache instead of disk. A low rate often means degraded application performance.
- _Connection health_. Checks the number of connections and their utilization. The biggest risk is running out of connections, but many idle or blocked connections can also indicate problems.
- _Vacuum health_. Vacuum prevents transaction id wraparound, which can make the database stop accepting writes. Postgres uses 32-bit transaction ids, so after about 2 billion transactions it must reuse them. To do that it "freezes" old records, replacing their transaction ids with a special value that means distant past. This check looks for tables that need vacuuming to prevent wraparound.
- _Replication health_. Monitors lag between primary and replicas, replication status, and replication slot usage.
- _Constraint health_. Postgres rejects transactions that would violate a constraint, but invalid constraints can appear after loading data or in recovery scenarios. This check looks for invalid constraints.
- _Sequence health_. Looks for sequences at risk of exceeding their maximum value.

### Postgres client library

The server connects with [node-postgres](https://node-postgres.com/) (`pg`). SQL is parsed with [`libpg-query`](https://github.com/constructive-io/libpg-query-node), which wraps the actual PostgreSQL parser.

### Protected SQL execution

AI amplifies the long-standing challenge of protecting databases from mistakes and attacks. Restricted mode focuses on integrity: preventing LLM-generated SQL from modifying or deleting data or changing the schema outside of your change management process.

The simplest way to guarantee read-only SQL is a database user with read-only permissions. Many find that cumbersome, so restricted mode enforces read-only execution on a read-write connection. Every statement runs inside `BEGIN TRANSACTION READ ONLY`. That alone can be circumvented, for example by issuing `ROLLBACK` and then starting a new transaction:

```sql
ROLLBACK; DROP TABLE users;
```

To prevent this the SQL is parsed before execution with `libpg-query`, and anything that is not on an allowlist of statement types, parse tree nodes and functions is rejected. That includes `COMMIT` and `ROLLBACK`. Function and operator names are checked too, and a call is refused, naming the object, when a function or operator of the same name in another schema on the search path could be picked instead; it stays refused until that object is dropped, renamed or moved off the search path. An installed extension's function or operator is exempt only when a trusted owner owns it, since the role that created a trusted extension can add its own functions to it. Attribute notation (`(x).f`, which Postgres runs as `f(x)`) is refused for a name off the allowlist that a one-argument function on the path has, such as `pg_terminate_backend`, even when a column of that name exists, since Postgres also runs `x.f` as `f(x)` when `x` is a function in FROM; read such a column without a qualifier. Types may be qualified only with `pg_catalog`, and a cast (`x::t`, `t(x)` or `(x).t`) is refused when the type reaches the target of a cast function no trusted owner owns (a qualified column named like such a type is refused too, as above; read it without a qualifier). Every call is refused while code no trusted owner owns can run with nothing in the SQL naming it: a cast function that is implicit or assignment, or casts to `json` or `jsonb` (which `to_json`, `row_to_json`, `json_agg` and the other JSON builders call); a domain whose CHECK calls such a function or operator (Postgres checks a domain wherever a value of it is input, such as `pg_input_is_valid` or a literal compared with an array column); or a range type with such a `subtype_diff` function (which the planner calls). A domain whose CHECK calls only built-in code runs, whoever owns it. `ANALYZE` of a table is allowed: it updates the planner statistics and, for a foreign table, samples the remote server. Views, row-level security policies, the expressions attached to a table the query reads (index expressions and predicates, table and partition CHECKs, generated columns) and the functions they call, and the domain CHECKs, cast functions, range functions and extension members a trusted owner owns, are not checked and are trusted. A trusted owner is a superuser or a member of a trusted role (`--trusted-roles`, config `trustedRoles`), by default the admin roles of managed services that give no real superuser: `rds_superuser` (Amazon RDS and Aurora), `azure_pg_admin` (Azure), `cloudsqlsuperuser` (Cloud SQL), `alloydbsuperuser` (AlloyDB) and `neon_superuser` (Neon). Every member of a listed role is trusted like a superuser, and on a self-hosted server a role with `CREATEROLE` could create a role with one of the default names and plant code through it, so pass `--trusted-roles=` (or set `trustedRoles: []`) where no managed service applies. The common stored procedure languages, including PL/pgSQL and PL/Python, do not allow `COMMIT` or `ROLLBACK` inside functions, but if you have unsafe procedural languages enabled, the read-only protection could be circumvented.

Restricted mode also limits each statement to 30 seconds by default (`--statement-timeout`). Postgres enforces the limit and cancels the statement.

The two modes sit at opposite ends of the convenience and safety spectrum:

- "Unrestricted" gives maximum flexibility for development environments where speed matters and there is no valuable or sensitive data.
- "Restricted" is conservative, erring on the side of safety even when that is inconvenient. It is meant for databases exposed to untrusted users. For databases holding valuable or sensitive data, also use a database role with limited permissions.

## Development

Requirements: Node.js 26+ and pnpm 12. Clone and build as shown in [Run the server](#run-the-server).

| Command                 | Purpose                                                  |
| ----------------------- | -------------------------------------------------------- |
| `pnpm build`            | Build to `dist/`.                                        |
| `pnpm check`            | Lint and format check (Ultracite: oxlint and oxfmt).     |
| `pnpm fix`              | Apply lint and format fixes.                             |
| `pnpm typecheck`        | Type check with `tsc`.                                   |
| `pnpm test:unit`        | Unit tests.                                              |
| `pnpm test:integration` | Integration tests against real databases (needs Docker). |

The integration tests start Postgres 15 to 19 in containers. Set `PG_VERSIONS=16` to run a single version, and `REQUIRE_DOCKER=1` to fail instead of skip when Docker is missing.

`pnpm install` installs git hooks (`lefthook.yml`) that check formatting and lint on commit and run the typecheck and build on push.

## License

MIT. See [LICENSE](LICENSE).
