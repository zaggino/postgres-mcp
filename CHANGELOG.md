# Changelog

## [1.3.1](https://github.com/zaggino/postgres-mcp/compare/v1.3.0...v1.3.1) (2026-12-26)


### Bug Fixes

* note every rule replacement and guess fewer parameter types ([#113](https://github.com/zaggino/postgres-mcp/issues/113)) ([e2a9370](https://github.com/zaggino/postgres-mcp/commit/e2a93705f7f38ccb2bae53de4aaea81b63597b78))

## [1.3.0](https://github.com/zaggino/postgres-mcp/compare/v1.2.1...v1.3.0) (2026-12-25)


### Features

* **advisor:** recommend indexes for UPDATE, DELETE, INSERT and MERGE ([#110](https://github.com/zaggino/postgres-mcp/issues/110)) ([6a354cd](https://github.com/zaggino/postgres-mcp/commit/6a354cd7a40ac42254e2429f12d1b245581bb744))


### Bug Fixes

* **explain:** say when a rule replaces a statement with another ([#112](https://github.com/zaggino/postgres-mcp/issues/112)) ([1fd8a87](https://github.com/zaggino/postgres-mcp/commit/1fd8a874f8ebf177756b2f4566fe1117aad39136))
* **explain:** show every plan of a statement a rule rewrites ([#111](https://github.com/zaggino/postgres-mcp/issues/111)) ([e081fa2](https://github.com/zaggino/postgres-mcp/commit/e081fa2a3f4ff46b1cceb2096ad29dc8a394cb4b))


### Performance Improvements

* **sql:** cut the statements the session reset sends ([#107](https://github.com/zaggino/postgres-mcp/issues/107)) ([df96e4a](https://github.com/zaggino/postgres-mcp/commit/df96e4a27a0950bfebd5719c5a277008e3841814))
* **sql:** send the shadow precheck with BEGIN ([#109](https://github.com/zaggino/postgres-mcp/issues/109)) ([f724938](https://github.com/zaggino/postgres-mcp/commit/f724938aa5b5e18f590de221bea875ae2f61190e))

## [1.2.1](https://github.com/zaggino/postgres-mcp/compare/v1.2.0...v1.2.1) (2026-12-23)


### Bug Fixes

* **health:** log a refused check at WARNING ([#104](https://github.com/zaggino/postgres-mcp/issues/104)) ([82d1a34](https://github.com/zaggino/postgres-mcp/commit/82d1a3408eff9b9aa1d4f80fcbe559318be518e5))
* **log:** give every stderr line a level ([#103](https://github.com/zaggino/postgres-mcp/issues/103)) ([0d1f3bc](https://github.com/zaggino/postgres-mcp/commit/0d1f3bcfa6efa8a24f9bb5a74bd57fb6122a29e4))
* **sql:** place columns qualified with a join alias or an unwritten schema ([#101](https://github.com/zaggino/postgres-mcp/issues/101)) ([7640b08](https://github.com/zaggino/postgres-mcp/commit/7640b086ceab0dd0ecaa70ee49476c23b96b23b2))
* **sql:** return [] for every empty result set without columns ([#105](https://github.com/zaggino/postgres-mcp/issues/105)) ([4458793](https://github.com/zaggino/postgres-mcp/commit/4458793639b2b65bd5944ccd108b10209cbe3ecf))

## [1.2.0](https://github.com/zaggino/postgres-mcp/compare/v1.1.1...v1.2.0) (2026-12-22)


### Features

* **advisor:** order index columns by query weight and selectivity ([#94](https://github.com/zaggino/postgres-mcp/issues/94)) ([2755597](https://github.com/zaggino/postgres-mcp/commit/27555973e7fef3315f085178aa087b9a6bf34cda))
* **explain:** compare the current plan with the hypothetical one ([#72](https://github.com/zaggino/postgres-mcp/issues/72)) ([8b35d7c](https://github.com/zaggino/postgres-mcp/commit/8b35d7cc0c08dc2b1769e7fdd0da1e04fc776de9))
* **sql:** run CALL and DO blocks that commit in unrestricted mode ([#89](https://github.com/zaggino/postgres-mcp/issues/89)) ([b3e16e5](https://github.com/zaggino/postgres-mcp/commit/b3e16e58b9ced4bece408c77eb71fd1d57969d67))
* **sql:** run statements that cannot run in a transaction ([#79](https://github.com/zaggino/postgres-mcp/issues/79)) ([c88aaf5](https://github.com/zaggino/postgres-mcp/commit/c88aaf50cb5bb6d3c6d47822963431f4422ee9a2))
* **tools:** report MAINTAIN and column-level privileges in object listings ([#90](https://github.com/zaggino/postgres-mcp/issues/90)) ([1446528](https://github.com/zaggino/postgres-mcp/commit/1446528f5b86ccf280eca2d376e99fc6d0747c08))


### Bug Fixes

* **advisor:** bind query parameters from the parse tree ([#82](https://github.com/zaggino/postgres-mcp/issues/82)) ([c2d368d](https://github.com/zaggino/postgres-mcp/commit/c2d368d6f1b3fc3b865365a16007419c4110691b))
* **advisor:** skip workload queries that cannot be explained ([#83](https://github.com/zaggino/postgres-mcp/issues/83)) ([46d590e](https://github.com/zaggino/postgres-mcp/commit/46d590e5e7c94247224d2aa7afb9b5c97fb4324c))
* **explain:** count index scans by plan node type ([#75](https://github.com/zaggino/postgres-mcp/issues/75)) ([96ccf1a](https://github.com/zaggino/postgres-mcp/commit/96ccf1acdb17cd7c46e105e82e95fd7f4c4df13e))
* **explain:** refuse more than one statement in explain and advisor queries ([#84](https://github.com/zaggino/postgres-mcp/issues/84)) ([46d9041](https://github.com/zaggino/postgres-mcp/commit/46d904185a85696a268f6ad1a022ea83d23db28b))
* **registry:** connect to databases with reserved characters in their names ([#93](https://github.com/zaggino/postgres-mcp/issues/93)) ([935fca9](https://github.com/zaggino/postgres-mcp/commit/935fca985f87aa6bd03a0e9adc64fa2f1c5521a1))
* **sql:** infer each parameter's type separately when one has none ([#87](https://github.com/zaggino/postgres-mcp/issues/87)) ([da08c27](https://github.com/zaggino/postgres-mcp/commit/da08c27937dd47b1984230d2f357f18230b5ace8))
* **sql:** infer parameter types in mixed and repeated expressions ([#95](https://github.com/zaggino/postgres-mcp/issues/95)) ([4005fa8](https://github.com/zaggino/postgres-mcp/commit/4005fa87ce55e87d74950c5b6972a64fe9d82984))
* **sql:** infer types in the remaining mixed and repeated expressions ([#100](https://github.com/zaggino/postgres-mcp/issues/100)) ([bab7c1c](https://github.com/zaggino/postgres-mcp/commit/bab7c1c371150c1818a042be7397085ef3d7f570))
* **sql:** make SafeSqlDriver force read-only transactions itself ([#74](https://github.com/zaggino/postgres-mcp/issues/74)) ([d0ffae0](https://github.com/zaggino/postgres-mcp/commit/d0ffae04473cd3cdeb06f6d537e5305a829b0827))
* **sql:** take the type of an untyped parameter from Postgres ([#86](https://github.com/zaggino/postgres-mcp/issues/86)) ([97c6add](https://github.com/zaggino/postgres-mcp/commit/97c6add5968a668605db4b1aa2ec85db3837fb78))
* **sql:** walk each expression that ORDER BY names once ([#88](https://github.com/zaggino/postgres-mcp/issues/88)) ([51fed65](https://github.com/zaggino/postgres-mcp/commit/51fed6598d3533100189702b8f3c64c51cd1f999))
* **tools:** return rows for a zero-column SELECT ([#96](https://github.com/zaggino/postgres-mcp/issues/96)) ([c87d30a](https://github.com/zaggino/postgres-mcp/commit/c87d30abdb8f1e742979145536b52a1bcb3e0165))


### Performance Improvements

* **advisor:** generate candidates from condition columns only ([#78](https://github.com/zaggino/postgres-mcp/issues/78)) ([c3a6f8c](https://github.com/zaggino/postgres-mcp/commit/c3a6f8cdb4d9fcef0765a007d66ab0a38dc9761c))
* **registry:** answer unknown database names from a recent discovery ([#80](https://github.com/zaggino/postgres-mcp/issues/80)) ([1873772](https://github.com/zaggino/postgres-mcp/commit/1873772115669e4c4ce90813ec9a7149f617ded0))
* **sql:** reset the session after the call returns ([#81](https://github.com/zaggino/postgres-mcp/issues/81)) ([ded2b82](https://github.com/zaggino/postgres-mcp/commit/ded2b82f4e72682708e3a5f124dedebe7ef12b54))

## [1.1.1](https://github.com/zaggino/postgres-mcp/compare/v1.1.0...v1.1.1) (2026-12-10)


### Bug Fixes

* **advisor:** credit columns in DML-level WITH and ordinal ORDER BY ([#65](https://github.com/zaggino/postgres-mcp/issues/65)) ([ca23ff3](https://github.com/zaggino/postgres-mcp/commit/ca23ff3ede8b4f7088606c0c12f0ab5dc8e8e3e0))
* **advisor:** key target-list aliases by the query level that defines them ([#60](https://github.com/zaggino/postgres-mcp/issues/60)) ([648ca86](https://github.com/zaggino/postgres-mcp/commit/648ca865b1c2aca7ab07fad7237597963562ad1d))
* **advisor:** resolve columns against the query level that can see them ([#61](https://github.com/zaggino/postgres-mcp/issues/61)) ([23809d3](https://github.com/zaggino/postgres-mcp/commit/23809d3859643eb2295a836ae946cb564ec813ea))
* **advisor:** resolve workload tables by schema ([#66](https://github.com/zaggino/postgres-mcp/issues/66)) ([96099e3](https://github.com/zaggino/postgres-mcp/commit/96099e34186cf7260885993bb3fde4f859365dd6))
* **explain:** report a missing hypothetical-index plan as a clear error ([#64](https://github.com/zaggino/postgres-mcp/issues/64)) ([fbee3a9](https://github.com/zaggino/postgres-mcp/commit/fbee3a96be11a26e5ddfc7c1cb880fda909499a4))
* **index:** quote index columns in the hypothetical CREATE INDEX ([#67](https://github.com/zaggino/postgres-mcp/issues/67)) ([6983c03](https://github.com/zaggino/postgres-mcp/commit/6983c03c485f4734c24c41384d3d39f12bca563e))
* **main:** cancel running statements and bound shutdown ([#58](https://github.com/zaggino/postgres-mcp/issues/58)) ([4e3a35f](https://github.com/zaggino/postgres-mcp/commit/4e3a35fdb1f74e40abf5dd4b01d7062b0a3b7a2e))
* **registry:** cancel discovery when every call waiting on it is cancelled ([#68](https://github.com/zaggino/postgres-mcp/issues/68)) ([af290a7](https://github.com/zaggino/postgres-mcp/commit/af290a7919208e3c52d3659f04b2014c6df68829))
* **sql:** send query cancel requests over TLS when the connection uses it ([#62](https://github.com/zaggino/postgres-mcp/issues/62)) ([c9c3d54](https://github.com/zaggino/postgres-mcp/commit/c9c3d546bfbf98c9cfd34020864dabd9ccd64062))

## [1.1.0](https://github.com/zaggino/postgres-mcp/compare/v1.0.0...v1.1.0) (2026-12-02)


### Features

* **sql:** check casts and trusted owners in restricted mode ([#55](https://github.com/zaggino/postgres-mcp/issues/55)) ([73f35b2](https://github.com/zaggino/postgres-mcp/commit/73f35b203d027c1239beafc386acbc262c15595a))


### Bug Fixes

* **health:** read index columns from the catalog instead of splitting the definition ([#57](https://github.com/zaggino/postgres-mcp/issues/57)) ([50ce709](https://github.com/zaggino/postgres-mcp/commit/50ce7099007456f8425876e00c8f49db60ed2b28))
* **index:** make the advisor's greedy pick independent of candidate order ([#52](https://github.com/zaggino/postgres-mcp/issues/52)) ([df83c2c](https://github.com/zaggino/postgres-mcp/commit/df83c2c8460a2fb2a049d6cb805a3082e938c598))
* **index:** order advisor candidate columns by equality, other filters, then sort columns ([#53](https://github.com/zaggino/postgres-mcp/issues/53)) ([15690c1](https://github.com/zaggino/postgres-mcp/commit/15690c177cbffca98d466c0630264e785c15f9d8))
* **sql:** reset session state on pooled connections after every call ([#50](https://github.com/zaggino/postgres-mcp/issues/50)) ([e376d6e](https://github.com/zaggino/postgres-mcp/commit/e376d6ecb3bcbc9232430bb7d12d344e81ea7ce0))
* **sql:** tighten restricted-mode allowlists and test PostgreSQL 18 and 19 ([#54](https://github.com/zaggino/postgres-mcp/issues/54)) ([ca6ef58](https://github.com/zaggino/postgres-mcp/commit/ca6ef5895b0bb2db7e0df842669ee87fb19f14b7))

## 1.0.0 (2026-11-30)


### ⚠ BREAKING CHANGES

* **restricted:** analyze_workload_indexes and analyze_query_indexes no longer declare method; object_type and sort_by are enums; limit, max_index_size_mb and queries are bounded in the schema; explain_query, the advisors and the other read-only tools can no longer write in unrestricted mode.
* **top-queries:** get_top_queries now sets isError when pg_stat_statements is installed but not preloaded.
* POSTGRES_MCP_INCLUDE_LANGFUSE_TRACE and the _langfuse_trace field of the index advisor results are removed. PostgreSQL 15, 16 and 17 are the supported servers; code paths for servers older than 13 are gone.
* **objects:** list_schemas, list_objects and get_object_details report full data types, privileges, CHECK and EXCLUDE constraint columns and no NOT NULL constraints, and get_object_details returns {} for an object that is not of the given object_type.
* execute_sql renames a later duplicate column to the lowest free <name>_N instead of keeping only the last value, and returns arrays of enum, composite, domain, box, lseg, line, path and polygon types as JSON arrays instead of array-literal strings.
* list_databases returns { cli?, config?, servers?: [{ server, prefix?, error?, databases }] } instead of { databases, servers }; an entry is a bare name or { database, state, idle_seconds_left?, error?, last_error? }, without source, and prefix is omitted when empty.
* the advisor's cost and multiple fields are numbers instead of text, index_estimated_size is replaced by index_size_bytes and total_size_bytes is a number, no recommendations returns an empty recommendations array instead of a sentence, unbounded improvements are null instead of the infinity sign, and a statement Postgres rejects during analysis now sets isError.
* get_top_queries without pg_stat_statements, and explain_query with hypothetical_indexes but without hypopg, now return the install guidance as an Error: result with isError instead of ordinary output.
* --transport=sse, --sse-host and --sse-port are removed, and the /sse and /messages endpoints are gone. Use --transport=streamable-http with --streamable-http-host/--streamable-http-port and the /mcp endpoint.
* execute_sql requires the sql argument; explain_query rejects hypothetical indexes that are not {table, columns: string[], using?} (a string columns value is no longer split into characters); analyze_query_indexes and analyze_workload_indexes omit _langfuse_trace unless POSTGRES_MCP_INCLUDE_LANGFUSE_TRACE=true.
* execute_sql output changes: date and time values are Postgres text instead of UTC ISO instants (no host time-zone shift, microseconds and infinity kept); bytea is hex text instead of a Buffer object; interval, point and circle are Postgres text instead of objects; int8 above 2^53 and int8[] elements are exact JSON numbers instead of strings; numeric[] elements are strings; float NaN and infinities are the strings "NaN", "Infinity" and "-Infinity" instead of null.
* without --access-mode or a config accessMode the server now runs in restricted (read-only) mode. Pass --access-mode=unrestricted to keep the previous behaviour.
* harden SQL error handling and the HTTP transports ([#8](https://github.com/zaggino/postgres-mcp/issues/8))
* DATABASE_URI and the positional database_url argument are removed, and every tool now requires a database argument.
* rewrite the server in typescript ([#1](https://github.com/zaggino/postgres-mcp/issues/1))

### Features

* accept comments and trailing commas in the config file ([#9](https://github.com/zaggino/postgres-mcp/issues/9)) ([899ae7f](https://github.com/zaggino/postgres-mcp/commit/899ae7f8c019eb41e17b5175ecca6675df3cf88b))
* cancel running statements and add a server-side statement timeout ([#14](https://github.com/zaggino/postgres-mcp/issues/14)) ([e98e876](https://github.com/zaggino/postgres-mcp/commit/e98e876fa5f30e4f01ca2e866ada30ba03d592db))
* default to restricted access mode ([#10](https://github.com/zaggino/postgres-mcp/issues/10)) ([550f4ff](https://github.com/zaggino/postgres-mcp/commit/550f4ffe2ef70b873ac787cfb9cf125da18cd4d7))
* drop the advisor trace and support PostgreSQL 15 to 17 ([#32](https://github.com/zaggino/postgres-mcp/issues/32)) ([a1e282c](https://github.com/zaggino/postgres-mcp/commit/a1e282cf7f6d8b3e88f397fb0cc031b60650b5a9))
* flag health, top-queries and index advisor failures with isError ([#25](https://github.com/zaggino/postgres-mcp/issues/25)) ([b0872c2](https://github.com/zaggino/postgres-mcp/commit/b0872c2090d4570678a2c88272f22cd568c2f02e))
* flag server-side errors and extend the server instructions ([#13](https://github.com/zaggino/postgres-mcp/issues/13)) ([23534eb](https://github.com/zaggino/postgres-mcp/commit/23534eb2e3246f01bd6550060e9d4860ca50d40b))
* group list_databases output by source ([#27](https://github.com/zaggino/postgres-mcp/issues/27)) ([c64e35f](https://github.com/zaggino/postgres-mcp/commit/c64e35f03565c6cc1595e6f6a84e133fad8e6152))
* harden SQL error handling and the HTTP transports ([#8](https://github.com/zaggino/postgres-mcp/issues/8)) ([c8f802b](https://github.com/zaggino/postgres-mcp/commit/c8f802b95d260b70c761e0d4376b0a6e18e8fa65))
* keep every execute_sql column and decode arrays of any type ([#28](https://github.com/zaggino/postgres-mcp/issues/28)) ([2fa611e](https://github.com/zaggino/postgres-mcp/commit/2fa611eebca574e21a8045096a182b6b50515f19))
* **objects:** list objects from pg_catalog with the role's privileges ([#29](https://github.com/zaggino/postgres-mcp/issues/29)) ([34b8f2e](https://github.com/zaggino/postgres-mcp/commit/34b8f2e75c65fbe4ac27e64b986ba53b59525e4d))
* remove the SSE transport ([#24](https://github.com/zaggino/postgres-mcp/issues/24)) ([477f255](https://github.com/zaggino/postgres-mcp/commit/477f2551b8ff4afca55496cb79d5a8ffc53df63d))
* require execute_sql sql, type hypothetical indexes and drop the advisor trace by default ([#23](https://github.com/zaggino/postgres-mcp/issues/23)) ([a211f44](https://github.com/zaggino/postgres-mcp/commit/a211f447a98ce7424b1e4e648c60d372100f7fca))
* **restricted:** refuse shadowed functions and operators and tighten tool parameters ([#44](https://github.com/zaggino/postgres-mcp/issues/44)) ([cd564ba](https://github.com/zaggino/postgres-mcp/commit/cd564babdcdf274bbf313ac461e2227290295fc5))
* return postgres values exactly as sent in tool output ([#22](https://github.com/zaggino/postgres-mcp/issues/22)) ([cbdc593](https://github.com/zaggino/postgres-mcp/commit/cbdc593deb0f239e96a250b261b9d6e158a5785e))
* return typed structured results from the index advisor ([#26](https://github.com/zaggino/postgres-mcp/issues/26)) ([bb00ea1](https://github.com/zaggino/postgres-mcp/commit/bb00ea19c50f2c83fd56166128c87c5f69dfda50))
* rewrite the server in typescript ([#1](https://github.com/zaggino/postgres-mcp/issues/1)) ([60191d0](https://github.com/zaggino/postgres-mcp/commit/60191d08e2000078f721f11c5f14c6f6b4899167))
* serve multiple databases from one server ([#7](https://github.com/zaggino/postgres-mcp/issues/7)) ([b5ba64b](https://github.com/zaggino/postgres-mcp/commit/b5ba64b2ff6ea08377ab2f06d7607d3baf88e91a))
* **top-queries:** report a pg_stat_statements missing from shared_preload_libraries as a missing prerequisite ([#33](https://github.com/zaggino/postgres-mcp/issues/33)) ([721dd96](https://github.com/zaggino/postgres-mcp/commit/721dd96f4ded0e44b5c736571b35664891170e70))


### Bug Fixes

* **advisor:** correct parameter binding and keep workload case ([#42](https://github.com/zaggino/postgres-mcp/issues/42)) ([8c91f0b](https://github.com/zaggino/postgres-mcp/commit/8c91f0bb05a8a17ff6b9babc5e0453e0d26f8936))
* **advisor:** handle zero workload costs in the index search ([#35](https://github.com/zaggino/postgres-mcp/issues/35)) ([3302158](https://github.com/zaggino/postgres-mcp/commit/3302158e089c043b00a3de84fc163d55a973f50a))
* **advisor:** resolve columns by scope and catalog ([#43](https://github.com/zaggino/postgres-mcp/issues/43)) ([9b2428d](https://github.com/zaggino/postgres-mcp/commit/9b2428d6c38b041d0a3e714be13d55baf9da153d))
* **config:** default server uris to port 5432 and the postgres database ([#11](https://github.com/zaggino/postgres-mcp/issues/11)) ([0951408](https://github.com/zaggino/postgres-mcp/commit/095140884db57d1d6aa166fb9da77b1cbe20ffb9))
* decode query rows with strict cell readers and isolate health checks ([#21](https://github.com/zaggino/postgres-mcp/issues/21)) ([cebe91a](https://github.com/zaggino/postgres-mcp/commit/cebe91a3105a11d69a72d985b591a9b80a02f2e2))
* **execute_sql:** look up array types before the statement commits ([#36](https://github.com/zaggino/postgres-mcp/issues/36)) ([ee9a955](https://github.com/zaggino/postgres-mcp/commit/ee9a95536f096a39eae0874186b27e91e62a551a))
* **execute_sql:** reset hypothetical indexes after each call ([#34](https://github.com/zaggino/postgres-mcp/issues/34)) ([ae3173e](https://github.com/zaggino/postgres-mcp/commit/ae3173e8d7d9c45cb9dd57bc06a3196452843cf5))
* **explain:** reset hypothetical indexes on the connection that created them ([#31](https://github.com/zaggino/postgres-mcp/issues/31)) ([505aaf5](https://github.com/zaggino/postgres-mcp/commit/505aaf5b037dcd774f2e66d08a6951588f1ab579))
* **explain:** validate hypothetical index definitions ([#30](https://github.com/zaggino/postgres-mcp/issues/30)) ([9a01aa6](https://github.com/zaggino/postgres-mcp/commit/9a01aa6cc7b1629669168715dc0fd4bfe179d20c))
* **health:** repair table-size, version, replication and sequence checks ([#41](https://github.com/zaggino/postgres-mcp/issues/41)) ([85ee8f9](https://github.com/zaggino/postgres-mcp/commit/85ee8f9ce2bced2295b64746a9c325dcb08e68b0))
* **restricted:** force standard_conforming_strings on for restricted calls ([#37](https://github.com/zaggino/postgres-mcp/issues/37)) ([7c0bf54](https://github.com/zaggino/postgres-mcp/commit/7c0bf54aaa85ab9cb833a97c92c26ec35d632dd4))
* **restricted:** put pg_catalog first on search_path and reject empty queries ([#40](https://github.com/zaggino/postgres-mcp/issues/40)) ([2d3da6b](https://github.com/zaggino/postgres-mcp/commit/2d3da6b41b1504fdf7c42a34613a830e3c178e2a))
* **restricted:** refuse attribute notation that calls a function off the allowlist ([#45](https://github.com/zaggino/postgres-mcp/issues/45)) ([599ce9e](https://github.com/zaggino/postgres-mcp/commit/599ce9efefbef8746bf337f83fb8dd15ec97f819))
* **restricted:** reject ts_stat and ts_rewrite, which run unchecked query text ([#38](https://github.com/zaggino/postgres-mcp/issues/38)) ([4c35fc1](https://github.com/zaggino/postgres-mcp/commit/4c35fc1ebe8752b5c881d5394119b012fdfe7f8e))
* **sql:** only invalidate the pool on connection-level errors ([#16](https://github.com/zaggino/postgres-mcp/issues/16)) ([6256bad](https://github.com/zaggino/postgres-mcp/commit/6256baded9c85cc7eeb81b1464276cda289fd75e))
