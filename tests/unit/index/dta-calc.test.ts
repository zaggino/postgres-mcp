import { beforeAll, expect, test, vi } from 'vitest';

import { ExplainPlanArtifact } from '../../../src/artifacts.ts';
import { DatabaseTuningAdvisor } from '../../../src/index/dta-calc.ts';
import type { IndexConfiguration, IndexCandidate, QueryWeight } from '../../../src/index/index-opt-base.ts';
import { IndexTuningBase, indexCandidate } from '../../../src/index/index-opt-base.ts';
import { operatorContext } from '../../../src/sql/bind-params.ts';
import { CatalogColumns } from '../../../src/sql/catalog-columns.ts';
import { CellError } from '../../../src/sql/cells.ts';
import { collectColumns } from '../../../src/sql/column-collector.ts';
import { identifier } from '../../../src/sql/literal.ts';
import { AstNode, loadParser, parseSql } from '../../../src/sql/pg-ast.ts';
import type { SqlExecutor } from '../../../src/sql/safe-sql.ts';
import type { Row } from '../../../src/sql/sql-driver.ts';
import { catalogExecutor, catalogRows, isCatalogQuery } from '../../support/catalog.ts';
import { fakeExecutor, sentQueries } from '../../support/fake-executor.ts';

const ID_FALLBACK_PATTERN = /id = (?:46|'46')/u;
const STATUS_FALLBACK_PATTERN = /status = (?:'active'|'sample_value')/u;
const BETWEEN_FALLBACK_PATTERN = /BETWEEN (?:10 AND 100|42 AND 42)/u;
const PLAN_CHANGE_PATTERN = /sequential scans replaced|new index scans/u;
const MB = 1024 * 1024;

type QueryHandler = (query: string) => Row[] | undefined;

beforeAll(async () => {
  await loadParser();
});

function rows(...items: Row[]): Row[] {
  return items;
}

/** The columns the catalog has for the tables the queries of these tests read. */
const CATALOG = {
  users: ['id', 'name', 'email', 'age', 'status', 'created'],
  orders: ['id', 'user_id', 'status', 'total', 'amount', 'order_date'],
};

/** A driver answering the catalog column lookup from `CATALOG`, the existing-index lookup with no indexes, and every other query through `handler` (empty by default). */
function createDriver(handler: QueryHandler = () => []) {
  return fakeExecutor((query) => {
    if (isCatalogQuery(query)) {
      return catalogRows(CATALOG);
    }
    // No table has an index
    return query.includes('pg_get_indexdef') ? [] : handler(query);
  });
}

/** Answers the n-th query with the n-th response, and later queries with no result set. */
function sequential(responses: Row[][]): QueryHandler {
  let next = 0;
  return () => {
    const response = responses[next];
    next += 1;
    return response;
  };
}

function createAdvisor(driver: SqlExecutor = createDriver()) {
  return new DatabaseTuningAdvisor(driver, {
    budgetMb: 10,
    maxRuntimeSeconds: 60,
  });
}

async function parseStatement(query: string): Promise<AstNode> {
  const { stmts } = await parseSql(query);
  const stmt = AstNode.from(stmts[0]?.stmt);
  if (!stmt) {
    throw new Error(`Cannot parse: ${query}`);
  }
  return stmt;
}

async function queryWeight(query: string): Promise<QueryWeight> {
  return { query, stmt: await parseStatement(query), weight: 1 };
}

function toRecord(columns: ReadonlyMap<string, ReadonlySet<string>>): Record<string, string[]> {
  return Object.fromEntries([...columns].map(([table, cols]) => [table, [...cols].sort()]));
}

function tableColumns(indexes: readonly IndexCandidate[]) {
  return indexes.map((idx) => [idx.index.table, [...idx.index.columns]]);
}

test('extract columns of a query without table columns is empty', async () => {
  const dta = createAdvisor();
  const columns = await dta.sqlBindParams.extractColumns('SELECT 1');
  expect(toRecord(columns)).toEqual({});
});

test('extract columns of invalid SQL is empty', async () => {
  const dta = createAdvisor();
  const columns = await dta.sqlBindParams.extractColumns('INVALID SQL');
  expect(toRecord(columns)).toEqual({});
});

test('extract columns of a subquery collects the outer and inner tables', async () => {
  const dta = createAdvisor();
  const query = "SELECT * FROM users WHERE id IN (SELECT user_id FROM orders WHERE status = 'pending')";
  const columns = await dta.sqlBindParams.extractColumns(query);
  expect(toRecord(columns)).toEqual({
    users: ['id'],
    orders: ['status', 'user_id'],
  });
});

test('an index recommendation exposes its table, columns and definition', () => {
  const idx = indexCandidate('users', ['name', 'email']);
  expect(idx.index.table).toBe('users');
  expect([...idx.index.columns]).toEqual(['name', 'email']);
  expect(idx.index.definition).toBe(
    'CREATE INDEX postgres_mcp_idx_users_name_email_2 ON users USING btree (name, email)'
  );
});

test('an index recommendation quotes the column names that need it, as quote_ident does', () => {
  const idx = indexCandidate('users', ['user_id', 'type', 'OrderDate', 'order', 'int', 'left', '1a', 'a)b', 'say"hi']);
  expect(idx.index.definition).toBe(
    'CREATE INDEX postgres_mcp_idx_users_user_id_type_OrderDate_order_int_left_1a_a_b_say_hi_9 ON users USING btree ' +
      '(user_id, type, "OrderDate", "order", "int", "left", "1a", "a)b", "say""hi")'
  );
});

test('index recommendations with the same table and columns have equal definitions', () => {
  const idx1 = indexCandidate('users', ['name']);
  const idx2 = indexCandidate('users', ['name']);
  const idx3 = indexCandidate('users', ['email']);

  expect(idx1.index).toEqual(idx2.index);
  expect(idx1.index).not.toEqual(idx3.index);
});

test('extract columns from a simple query', async () => {
  const dta = createAdvisor();
  const columns = await dta.sqlBindParams.extractColumns("SELECT * FROM users WHERE name = 'Alice' ORDER BY age");
  expect(toRecord(columns)).toEqual({ users: ['age', 'name'] });
});

test('extract columns from a query with JOINs', async () => {
  const dta = createAdvisor();
  const columns = await dta.sqlBindParams.extractColumns(`
    SELECT u.name, o.order_date
    FROM users u
    JOIN orders o ON u.id = o.user_id
    WHERE o.status = 'pending'
    `);
  expect(toRecord(columns)).toEqual({
    users: ['id', 'name'],
    orders: ['order_date', 'status', 'user_id'],
  });
});

test('generate candidates creates single-column candidates', async () => {
  const driver = createDriver(
    sequential([
      // information_schema.columns
      rows({
        table_name: 'users',
        column_name: 'name',
        data_type: 'character varying',
        character_maximum_length: 150,
        avg_width: 30,
        potential_long_text: true,
      }),
    ])
  );
  const dta = createAdvisor(driver);

  const queries = [await queryWeight("SELECT * FROM users WHERE name = 'Alice'")];
  const candidates = await dta.generateCandidates(queries);

  expect(tableColumns(candidates)).toContainEqual(['users', ['name']]);
});

/** The candidates for `queries`, with every column of users a short integer column. */
async function usersCandidates(...queries: string[]): Promise<(string | string[])[][]> {
  const column = (name: string): Row => ({
    table_name: 'users',
    column_name: name,
    data_type: 'integer',
    character_maximum_length: null,
    avg_width: 4,
    potential_long_text: false,
  });
  const dta = createAdvisor(createDriver(sequential([rows(...CATALOG.users.map(column))])));
  const weights = await Promise.all(queries.map(queryWeight));
  return tableColumns(await dta.generateCandidates(weights));
}

test('generate candidates puts filter columns before ORDER BY-only columns', async () => {
  // The select list names age first, so the query walk meets it before status.
  await expect(usersCandidates("SELECT age FROM users WHERE status = 'active' ORDER BY age")).resolves.toEqual([
    ['users', ['status']],
    ['users', ['age']],
    ['users', ['status', 'age']],
  ]);
});

test('generate candidates puts equality filter columns before range filter columns', async () => {
  // By name alone, age would lead.
  await expect(usersCandidates("SELECT * FROM users WHERE age > 30 AND status = 'active'")).resolves.toContainEqual([
    'users',
    ['status', 'age'],
  ]);
});

test('generate candidates order columns of one kind by name, whatever the order of the queries', async () => {
  const queries = ["SELECT * FROM users WHERE status = 'active'", 'SELECT * FROM users WHERE age = 30'];

  await expect(usersCandidates(...queries)).resolves.toContainEqual(['users', ['age', 'status']]);
  await expect(usersCandidates(...queries.toReversed())).resolves.toContainEqual(['users', ['age', 'status']]);
});

test('generate candidates treat a column as an equality when any query compares it for one', async () => {
  // The first query alone would put status first.
  await expect(
    usersCandidates("SELECT * FROM users WHERE status = 'active' AND age > 30", 'SELECT * FROM users WHERE age = 5')
  ).resolves.toContainEqual(['users', ['age', 'status']]);
});

test('analyze workload recommends indexes for the workload tables', async () => {
  const driver = createDriver((query) => {
    if (query.includes('pg_extension')) {
      return rows({ extversion: '1.4.0' });
    }
    if (query.includes('pg_stat_statements')) {
      return rows({
        query: 'SELECT * FROM users WHERE id IN (SELECT user_id FROM orders)',
        calls: 100,
        avg_exec_time: 10,
      });
    }
    if (query.includes('EXPLAIN')) {
      // Cost with a hypothetical index, otherwise the current cost
      return rows({
        'QUERY PLAN': [
          {
            Plan: { 'Total Cost': query.includes('COSTS TRUE') ? 80 : 100 },
          },
        ],
      });
    }
    if (query.includes('hypopg_reset')) {
      return [];
    }
    if (query.includes('pg_catalog.unnest')) {
      return rows({
        table_name: 'users',
        column_name: 'id',
        data_type: 'integer',
        character_maximum_length: null,
        avg_width: 4,
        potential_long_text: false,
      });
    }
    if (query.includes('pg_stats')) {
      return rows({ total_width: 10, total_distinct: 100 });
    }
    if (query.includes('pg_extension')) {
      return rows({ extversion: '1.4.0' });
    }
    if (query.includes('hypopg_disable_index') || query.includes('hypopg_enable_index')) {
      return [];
    }
    if (query.includes('pg_total_relation_size')) {
      return rows({ rel_size: 100_000 });
    }
    if (query.includes('pg_stat_user_tables')) {
      return rows({ last_analyze: '2023-01-01 00:00:00+00' });
    }
    return [];
  });
  const dta = createAdvisor(driver);

  const session = await dta.analyzeWorkload({
    minCalls: 50,
    minAvgTimeMs: 5,
  });

  expect(session.recommendations.some((r) => ['users', 'orders'].includes(r.index.table))).toBe(true);
});

test('a recommended index on a long text column keeps its long text reason through the search', async () => {
  const driver = createDriver((query) => {
    if (query.includes('pg_extension')) {
      return rows({ extversion: '1.4.0' });
    }
    if (query.includes('EXPLAIN')) {
      return rows({ 'QUERY PLAN': [{ Plan: { 'Total Cost': query.includes('COSTS TRUE') ? 80 : 100 } }] });
    }
    if (query.includes('pg_catalog.unnest')) {
      return rows({
        table_name: 'users',
        column_name: 'name',
        data_type: 'text',
        character_maximum_length: null,
        avg_width: 20,
        potential_long_text: true,
      });
    }
    if (query.includes('pg_stats')) {
      return rows({ total_width: 10, total_distinct: 100 });
    }
    if (query.includes('pg_total_relation_size')) {
      return rows({ rel_size: 100_000 });
    }
    if (query.includes('pg_stat_user_tables')) {
      return rows({ last_analyze: '2023-01-01 00:00:00+00' });
    }
    return [];
  });

  const session = await createAdvisor(driver).analyzeWorkload({ queryList: ["SELECT * FROM users WHERE name = 'x'"] });

  expect(session.recommendations.map((r) => [r.index.table, r.potentialProblematicReason])).toEqual([
    ['users', 'long_text_column'],
  ]);
});

test('analyze workload rejects on a failing database and tolerates invalid SQL', async () => {
  const driver = createDriver();
  driver.executeResultSet.mockRejectedValue(new Error('HypoPG not available'));
  const dta = createAdvisor(driver);

  await expect(dta.analyzeWorkload({ minCalls: 50, minAvgTimeMs: 5 })).rejects.toThrow('HypoPG not available');

  driver.executeResultSet.mockResolvedValue({ columns: [], rows: [] });
  const columns = await dta.sqlBindParams.extractColumns('INVALID SQL');
  expect(toRecord(columns)).toEqual({});
});

test('index exists compares table, type and columns of existing definitions', () => {
  const dta = createAdvisor();

  const testCases: [string, IndexCandidate, string, boolean][] = [
    [
      'Exact match',
      indexCandidate('users', ['name']),
      'CREATE INDEX postgres_mcp_idx_users_name_1 ON users USING btree (name)',
      true,
    ],
    [
      'Primary key detection',
      indexCandidate('users', ['id']),
      'CREATE UNIQUE INDEX users_pkey ON public.users USING btree (id)',
      true,
    ],
    [
      'Schema-qualified match',
      indexCandidate('users', ['email']),
      'CREATE UNIQUE INDEX users_email_key ON public.users USING btree (email)',
      true,
    ],
    [
      'Hash index with different column order',
      indexCandidate('orders', ['customer_id', 'product_id'], 'hash'),
      'CREATE INDEX orders_idx ON orders USING hash (product_id, customer_id)',
      true,
    ],
    [
      'Partial coverage - not enough',
      indexCandidate('products', ['category', 'name', 'price']),
      'CREATE INDEX products_category_idx ON products USING btree (category)',
      false,
    ],
    [
      'Different index type',
      indexCandidate('payments', ['method', 'status'], 'hash'),
      'CREATE INDEX payments_method_status_idx ON payments USING btree (method, status)',
      false,
    ],
    [
      'Expression index vs regular column',
      indexCandidate('users', ['name']),
      'CREATE INDEX users_name_idx ON users USING btree (lower(name))',
      false,
    ],
    [
      'Mixed-case column against its quoted definition',
      indexCandidate('users', ['OrderDate']),
      'CREATE INDEX users_orderdate_idx ON public.users USING btree ("OrderDate")',
      true,
    ],
    [
      'Mixed-case column against a lowercase one',
      indexCandidate('users', ['OrderDate']),
      'CREATE INDEX users_orderdate_idx ON public.users USING btree (orderdate)',
      false,
    ],
    [
      'Column named with SQL punctuation',
      indexCandidate('users', ['name', '(']),
      'CREATE INDEX users_name_paren_idx ON users USING btree (name, "(")',
      true,
    ],
  ];

  const results = testCases.map(([description, candidate, existingDef]) => [
    description,
    dta.indexExists(candidate, [existingDef]),
  ]);
  expect(results).toEqual(testCases.map(([description, , , expected]) => [description, expected]));

  // An existing definition the parser rejects raises instead of counting as no match
  expect(() =>
    dta.indexExists(indexCandidate('users', ['name']), ['CREATE INDEX users_name_idx ON users USING btree (name'])
  ).toThrow(/syntax error/u);
});

test('index size estimation handles positive, negative and zero ndistinct', () => {
  const dta = createAdvisor();

  expect(dta.estimateIndexSizeInternal({ totalWidth: 10, totalDistinct: 5 })).toBe(180); // 18.0 * 5.0 * 2.0
  expect(dta.estimateIndexSizeInternal({ totalWidth: 10, totalDistinct: -0.5 })).toBe(36); // 18.0 * 1.0 * 2.0
  expect(dta.estimateIndexSizeInternal({ totalWidth: 10, totalDistinct: 0 })).toBe(36); // 18.0 * 1.0 * 2.0
});

test('a string total cost in a plan is rejected instead of coerced to a number', () => {
  expect(() => IndexTuningBase.extractCostFromJsonPlan({ Plan: { 'Total Cost': '12.5' } })).toThrow(
    'Error extracting cost from plan'
  );
});

test('index size estimation fails on NULL column statistics instead of assuming zero width', async () => {
  const dta = createAdvisor(createDriver(() => rows({ total_width: null, total_distinct: 5 })));

  const error = await dta.estimateIndexSize('users', ['name']).catch((error_: unknown) => error_);

  expect(error).toBeInstanceOf(CellError);
  expect(error).toHaveProperty('message', expect.stringContaining('total_width'));
});

test('query statistics skip a statement whose text is hidden and keep the statistics of the rest as numbers', async () => {
  const dta = createAdvisor(
    createDriver(() =>
      rows({ query: null, calls: 40, avg_exec_time: 3 }, { query: 'SELECT 1', calls: 120, avg_exec_time: 7.5 })
    )
  );

  await expect(dta.getQueryStatsDirect()).resolves.toEqual([
    { query: 'SELECT 1', stats: { calls: 120, avgExecTimeMs: 7.5 } },
  ]);
});

test('filter long text columns drops candidates containing long text columns', async () => {
  const typeQueryResults = rows(
    {
      table_name: 'users',
      column_name: 'name',
      data_type: 'character varying',
      character_maximum_length: 50, // Short varchar - keep
      avg_width: 4,
      potential_long_text: false,
    },
    {
      table_name: 'users',
      column_name: 'bio',
      data_type: 'text', // Text type - needs length check
      character_maximum_length: null,
      avg_width: 105,
      potential_long_text: true,
    },
    {
      table_name: 'users',
      column_name: 'description',
      data_type: 'character varying',
      character_maximum_length: 200, // Long varchar - filter out
      avg_width: 70,
      potential_long_text: true,
    },
    {
      table_name: 'users',
      column_name: 'status',
      data_type: 'character varying',
      character_maximum_length: null, // Unlimited varchar - needs length check
      avg_width: 10,
      potential_long_text: true,
    }
  );
  const driver = createDriver((query) => (query.includes('information_schema.columns') ? typeQueryResults : undefined));
  const dta = createAdvisor(driver);

  const candidates = [
    indexCandidate('users', ['name']), // keep (short varchar)
    indexCandidate('users', ['bio']), // filter out (long text)
    indexCandidate('users', ['description']), // filter out (long varchar)
    indexCandidate('users', ['status']), // keep (unlimited varchar, short actual length)
    indexCandidate('users', ['name', 'status']), // keep
    indexCandidate('users', ['name', 'bio']), // filter out (long text)
    indexCandidate('users', ['description', 'status']), // filter out
  ];

  const filtered = await dta.filterLongTextColumns(candidates, 100);

  expect(tableColumns(filtered)).toEqual([
    ['users', ['name']],
    ['users', ['status']],
    ['users', ['name', 'status']],
  ]);
});

test('filterLongTextColumns keeps every candidate when the catalog resolves none of their tables', async () => {
  const dta = createAdvisor(catalogExecutor({}));
  const candidates = [indexCandidate('gone', ['bio'])];

  await expect(dta.filterLongTextColumns(candidates, 100)).resolves.toEqual(candidates);
});

test('filterLongTextColumns quotes table and column names in the catalog lookup', async () => {
  const driver = catalogExecutor({ "o'brien": ["it's"] }, () => [], { schemas: { "o'brien": "sch'ema" } });
  const dta = createAdvisor(driver);

  await dta.filterLongTextColumns([indexCandidate("o'brien", ["it's"])], 100);

  const query = sentQueries(driver.executeResultSet).find((text) => text.includes('p.table_key')) ?? '';
  for (const escaped of ["o''brien", "sch''ema", "it''s"]) {
    expect(query).toContain(escaped);
  }
});

test('workload analysis asks for ANALYZE when no table has been analyzed', async () => {
  const dta = new DatabaseTuningAdvisor(
    createDriver(sequential([rows({ extversion: '1.4.0' }), rows({ last_analyze: null })]))
  );

  await expect(dta.analyzeWorkload({ minCalls: 50, minAvgTimeMs: 5 })).rejects.toThrow('Statistics are not up-to-date');
});

test('basic workload analysis recommends indexes for the queried columns', async () => {
  const dta = new DatabaseTuningAdvisor(
    createDriver(
      sequential([
        // check if hypopg is enabled
        rows({ extversion: '1.4.0' }),
        // check last analyze
        rows({ last_analyze: '2024-01-01 00:00:00+00' }),
        // check if pg_stat_statements is installed
        rows({ extversion: '1.10' }),
        // pg_stat_statements
        rows(
          {
            query: "SELECT * FROM users WHERE name = 'Alice'",
            calls: 100,
            avg_exec_time: 10,
          },
          {
            query: 'SELECT * FROM orders WHERE user_id = 123',
            calls: 50,
            avg_exec_time: 5,
          }
        ),
        // information_schema.columns
        rows(
          {
            table_name: 'users',
            column_name: 'name',
            data_type: 'character varying',
            character_maximum_length: 150,
            avg_width: 30,
            potential_long_text: true,
          },
          {
            table_name: 'orders',
            column_name: 'user_id',
            data_type: 'integer',
            character_maximum_length: null,
            avg_width: 4,
            potential_long_text: false,
          }
        ),
        // EXPLAIN without indexes
        rows({ 'QUERY PLAN': [{ Plan: { 'Total Cost': 100 } }] }), // users.name
        rows({ 'QUERY PLAN': [{ Plan: { 'Total Cost': 150 } }] }), // orders.user_id
        rows({ rel_size: 10_000 }), // users table size
        rows({ rel_size: 10_000 }), // orders table size
        // pg_stats for size (users.name, orders.user_id)
        rows({ total_width: 10, total_distinct: 100 }),
        // EXPLAIN with users.name index
        rows({ 'QUERY PLAN': [{ Plan: { 'Total Cost': 50 } }] }), // users.name
        rows({ 'QUERY PLAN': [{ Plan: { 'Total Cost': 150 } }] }), // orders.user_id
        rows({ total_width: 8, total_distinct: 50 }),
        // EXPLAIN without orders.user_id index
        rows({ 'QUERY PLAN': [{ Plan: { 'Total Cost': 100 } }] }), // users.name
        rows({ 'QUERY PLAN': [{ Plan: { 'Total Cost': 75 } }] }), // orders.user_id
        // EXPLAIN with users.name and orders.user_id indexes
        rows({ 'QUERY PLAN': [{ Plan: { 'Total Cost': 50 } }] }), // users.name
        rows({ 'QUERY PLAN': [{ Plan: { 'Total Cost': 75 } }] }), // orders.user_id
      ])
    ),
    {
      budgetMb: 50,
      maxRuntimeSeconds: 300,
      maxIndexWidth: 2,
    }
  );

  const session = await dta.analyzeWorkload({
    minCalls: 50,
    minAvgTimeMs: 5,
  });

  expect(session.recommendations.length).toBeGreaterThan(0);
  expect(session.recommendations.some((r) => r.index.table === 'users' && r.index.columns.includes('name'))).toBe(true);
  expect(session.recommendations.some((r) => r.index.table === 'orders' && r.index.columns.includes('user_id'))).toBe(
    true
  );
});

test('replace parameters binds a string column to its most common value', async () => {
  const bind = createAdvisor().sqlBindParams;
  vi.spyOn(bind, 'extractStmtColumns').mockResolvedValue(new Map([['users', new Set(['name', 'id', 'status'])]]));
  const identify = vi.spyOn(bind, 'identifyParameterColumn').mockReturnValue(['users', 'name']);
  vi.spyOn(bind, 'getColumnStatistics').mockResolvedValue({
    kind: 'text',
    type: identifier('pg_catalog', 'varchar'),
    commonVals: ['John', 'Alice'],
    commonFreqs: null,
    histogramBounds: null,
  });

  const result = await bind.replaceParameters('SELECT * FROM users WHERE name = $1');

  expect(result).toBe(`SELECT * FROM users WHERE name = 'John'::"pg_catalog"."varchar"`);
  expect(identify).toHaveBeenCalledOnce();
});

test('replace parameters binds a numeric column by range or equality', async () => {
  const bind = createAdvisor().sqlBindParams;
  vi.spyOn(bind, 'extractStmtColumns').mockResolvedValue(new Map([['orders', new Set(['id', 'amount', 'user_id'])]]));
  vi.spyOn(bind, 'identifyParameterColumn').mockReturnValue(['orders', 'amount']);
  vi.spyOn(bind, 'getColumnStatistics').mockResolvedValue({
    kind: 'float',
    type: identifier('pg_catalog', 'numeric'),
    commonVals: ['99.99', '49.99'],
    commonFreqs: null,
    histogramBounds: ['10', '50', '100', '500'],
  });

  const range = await bind.replaceParameters('SELECT * FROM orders WHERE amount > $1');
  const equality = await bind.replaceParameters('SELECT * FROM orders WHERE amount = $1');

  expect(range).toBe(`SELECT * FROM orders WHERE amount > '100'::"pg_catalog"."numeric"`);
  expect(equality).toBe(`SELECT * FROM orders WHERE amount = '99.99'::"pg_catalog"."numeric"`);
});

test('replace parameters binds a date column to a date literal', async () => {
  const bind = createAdvisor().sqlBindParams;
  vi.spyOn(bind, 'extractStmtColumns').mockResolvedValue(
    new Map([['orders', new Set(['id', 'order_date', 'user_id'])]])
  );
  vi.spyOn(bind, 'identifyParameterColumn').mockReturnValue(['orders', 'order_date']);
  vi.spyOn(bind, 'getColumnStatistics').mockResolvedValue({
    kind: 'temporal',
    type: identifier('pg_catalog', 'timestamp'),
    commonVals: null,
    commonFreqs: null,
    histogramBounds: null,
  });

  const result = await bind.replaceParameters('SELECT * FROM orders WHERE order_date > $1');

  expect(result).toBe("SELECT * FROM orders WHERE order_date > '2023-01-15'");
});

test('replace parameters binds a LIKE parameter to a LIKE pattern', async () => {
  const bind = createAdvisor().sqlBindParams;
  vi.spyOn(bind, 'extractStmtColumns').mockResolvedValue(new Map([['users', new Set(['name', 'email'])]]));
  vi.spyOn(bind, 'identifyParameterColumn').mockReturnValue(['users', 'name']);
  vi.spyOn(bind, 'getColumnStatistics').mockResolvedValue({
    kind: 'text',
    type: identifier('pg_catalog', 'varchar'),
    commonVals: ['John', 'Alice'],
    commonFreqs: null,
    histogramBounds: null,
  });

  const result = await bind.replaceParameters('SELECT * FROM users WHERE name LIKE $1');

  expect(result).toBe("SELECT * FROM users WHERE name LIKE '%test%'");
});

test('replace parameters binds several parameters of a complex query by column', async () => {
  const bind = createAdvisor().sqlBindParams;
  vi.spyOn(bind, 'extractStmtColumns').mockResolvedValue(
    new Map([
      ['users', new Set(['id', 'name', 'status'])],
      ['orders', new Set(['id', 'user_id', 'amount', 'order_date'])],
    ])
  );
  const parameterColumns: [string, [string, string]][] = [
    ['status =', ['users', 'status']],
    ['amount BETWEEN', ['orders', 'amount']],
    ['order_date >', ['orders', 'order_date']],
  ];
  vi.spyOn(bind, 'identifyParameterColumn').mockImplementation(
    (context) => parameterColumns.find(([needle]) => context.includes(needle))?.[1]
  );
  vi.spyOn(bind, 'getColumnStatistics').mockImplementation((table, column) => {
    if (table === 'users' && column === 'status') {
      return Promise.resolve({
        kind: 'text',
        type: identifier('pg_catalog', 'varchar'),
        commonVals: ['active', 'inactive'],
        commonFreqs: null,
        histogramBounds: null,
      });
    }
    if (table === 'orders' && column === 'amount') {
      return Promise.resolve({
        kind: 'float',
        type: identifier('pg_catalog', 'numeric'),
        commonVals: ['99.99'],
        commonFreqs: null,
        histogramBounds: ['10', '50', '100'],
      });
    }
    if (table === 'orders' && column === 'order_date') {
      return Promise.resolve({
        kind: 'temporal',
        type: identifier('pg_catalog', 'timestamp'),
        commonVals: null,
        commonFreqs: null,
        histogramBounds: null,
      });
    }
    return Promise.resolve(null);
  });

  const query = `
    SELECT u.name, o.amount
    FROM users u
    JOIN orders o ON u.id = o.user_id
    WHERE u.status = $1
    AND o.amount BETWEEN $2 AND $3
    AND o.order_date > $4
    `;
  const result = await bind.replaceParameters(query);

  expect(result).toContain(`u.status = 'active'::"pg_catalog"."varchar"`);
  expect(result).toContain(`o.amount BETWEEN '10'::"pg_catalog"."numeric" AND '100'::"pg_catalog"."numeric"`);
  expect(result).toContain("o.order_date > '2023-01-15'");
});

test('replace parameters falls back to generic values when no column information is available', async () => {
  const bind = createAdvisor().sqlBindParams;
  vi.spyOn(bind, 'extractStmtColumns').mockResolvedValue(new Map());

  const simple = await bind.replaceParameters('SELECT * FROM users WHERE id = $1');
  expect(simple).toMatch(ID_FALLBACK_PATTERN);

  const complex = await bind.replaceParameters(
    `
    SELECT * FROM users
    WHERE status = $1
    AND created_at > $2
    AND name LIKE $3
    AND age BETWEEN $4 AND $5
    `
  );
  expect(complex).toMatch(STATUS_FALLBACK_PATTERN);
  expect(complex).toContain("created_at > '2023-01-01'");
  expect(complex).toContain("name like '%");
  expect(complex).toMatch(BETWEEN_FALLBACK_PATTERN);
});

test('extract columns returns the columns of the tables a query filters on', async () => {
  const bind = createAdvisor().sqlBindParams;

  const result = await bind.extractColumns('SELECT * FROM users WHERE name = $1 AND status = $2');

  expect(toRecord(result)).toEqual({ users: ['name', 'status'] });
});

test('identify parameter column finds the column compared with a parameter', () => {
  const bind = createAdvisor().sqlBindParams;
  const columns = new Map([
    ['users', ['id', 'name', 'status', 'email']],
    ['orders', ['id', 'user_id', 'amount', 'order_date']],
  ]);

  expect(bind.identifyParameterColumn('SELECT * FROM users WHERE name = $1', columns)).toEqual(['users', 'name']);
  expect(bind.identifyParameterColumn('SELECT * FROM users WHERE email LIKE $1', columns)).toEqual(['users', 'email']);
  expect(bind.identifyParameterColumn('SELECT * FROM orders WHERE amount > $1', columns)).toEqual(['orders', 'amount']);
  expect(bind.identifyParameterColumn('SELECT * FROM orders WHERE order_date BETWEEN $1 AND $2', columns)).toEqual([
    'orders',
    'order_date',
  ]);
  expect(bind.identifyParameterColumn('SELECT * FROM users WHERE $1', columns)).toBeUndefined();
});

test('get replacement value depends on the column type and operator', () => {
  const bind = createAdvisor().sqlBindParams;

  expect(
    bind.getReplacementValue(
      {
        kind: 'text',
        type: identifier('pg_catalog', 'varchar'),
        commonVals: ['active', 'pending', 'completed'],
        commonFreqs: null,
        histogramBounds: null,
      },
      operatorContext('status = $1')
    )
  ).toBe(`'active'::"pg_catalog"."varchar"`);
  expect(
    bind.getReplacementValue(
      {
        kind: 'float',
        type: identifier('pg_catalog', 'numeric'),
        commonVals: ['10', '20'],
        commonFreqs: null,
        histogramBounds: ['5', '15', '25', '50', '100'],
      },
      operatorContext('amount > $1')
    )
  ).toBe(`'25'::"pg_catalog"."numeric"`);
  expect(
    bind.getReplacementValue(
      {
        kind: 'temporal',
        type: identifier('pg_catalog', 'date'),
        commonVals: null,
        commonFreqs: null,
        histogramBounds: null,
      },
      operatorContext('created_at < $1')
    )
  ).toBe("'2023-01-15'");
  expect(
    bind.getReplacementValue(
      {
        kind: 'boolean',
        type: identifier('pg_catalog', 'bool'),
        commonVals: ['true', 'false'],
        commonFreqs: null,
        histogramBounds: null,
      },
      operatorContext('is_active = $1')
    )
  ).toBe('true');
});

test('filter candidates by query conditions drops candidates with unused columns', async () => {
  const dta = createAdvisor();
  const catalog = new CatalogColumns(createDriver());
  const usages = [
    await collectColumns(await parseStatement("SELECT * FROM users WHERE name = 'Alice' AND age > 25"), catalog),
    await collectColumns(
      await parseStatement("SELECT * FROM orders WHERE status = 'pending' AND total > 100"),
      catalog
    ),
  ];
  const candidates = [
    indexCandidate('users', ['name']),
    indexCandidate('users', ['name', 'email']), // email not in conditions
    indexCandidate('users', ['age']),
    indexCandidate('orders', ['status', 'total']),
    indexCandidate('orders', ['order_date']), // order_date not in conditions
  ];

  const filtered = dta.filterCandidatesByQueryConditions(usages, candidates);

  expect(tableColumns(filtered)).toEqual([
    ['users', ['name']],
    ['users', ['age']],
    ['orders', ['status', 'total']],
  ]);
});

test('greedy enumeration stops at the minimum time improvement', async () => {
  const dta = new DatabaseTuningAdvisor(createDriver(), {
    budgetMb: 1000,
    maxRuntimeSeconds: 120,
  });

  const queries = [await queryWeight('SELECT * FROM test_table WHERE col1 = 1')];
  const candidateIndexes = new Set<IndexCandidate>();
  for (let i = 0; i < 10; i += 1) {
    candidateIndexes.add(indexCandidate('test_table', [`col${i}`]));
  }
  const baseCost = 1000;

  // Workload cost by the number of indexes in the configuration
  const configCosts = [1000, 700, 560, 504, 479, 474, 469, 464, 459, 454, 449];
  const indexSizes = [1, 2, 2, 8, 16, 32, 32, 32, 32, 32].map((mb) => mb * MB);
  const baseRelationSize = 50 * MB;

  vi.spyOn(dta, 'evaluateConfigurationCost').mockImplementation((_queries, config) =>
    Promise.resolve(configCosts[config.length] ?? 0)
  );
  vi.spyOn(dta, 'estimateIndexSize').mockImplementation((_table, columns) => {
    const [column = ''] = columns;
    return Promise.resolve(indexSizes[Number(column.slice(3))] ?? MB);
  });
  vi.spyOn(dta, 'getTableSize').mockResolvedValue(baseRelationSize);

  dta.paretoAlpha = 2;

  const runGreedy = () => dta.enumerateGreedy(queries, new Set(), baseCost, new Set(candidateIndexes));

  // 5% threshold: stops after 3 indexes
  dta.minTimeImprovement = 0.05;
  const { indexes: finalIndexes, cost: finalCost } = await runGreedy();
  expect(finalIndexes.size).toBe(3);
  expect(finalCost).toBe(504);

  // A lower threshold includes more indexes
  dta.minTimeImprovement = 0.015;
  const { indexes: lowerThresholdIndexes } = await runGreedy();
  expect(lowerThresholdIndexes.size).toBeGreaterThanOrEqual(3);

  // A higher threshold includes only the first index
  dta.minTimeImprovement = 0.25;
  const { indexes: higherThresholdIndexes } = await runGreedy();
  expect(higherThresholdIndexes.size).toBe(1);
});

test('greedy enumeration called directly stops once maxRuntimeSeconds have elapsed since construction', async () => {
  const START_MS = 1_000_000_000;
  const STEP_MS = 10_000;
  let clock = START_MS;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);

  const queries = [await queryWeight('SELECT * FROM test_table WHERE col1 = 1')];
  const candidates = () => new Set([0, 1, 2, 3].map((i) => indexCandidate('test_table', [`col${i}`])));

  async function indexesChosen(maxRuntimeSeconds: number): Promise<number> {
    clock = START_MS;
    const dta = new DatabaseTuningAdvisor(createDriver(), { maxRuntimeSeconds });
    // Each cost evaluation takes ten seconds; every extra index halves the cost
    vi.spyOn(dta, 'evaluateConfigurationCost').mockImplementation((_queries, config) => {
      clock += STEP_MS;
      return Promise.resolve(1000 / 2 ** config.length);
    });
    vi.spyOn(dta, 'estimateIndexSize').mockResolvedValue(1024);
    vi.spyOn(dta, 'getTableSize').mockResolvedValue(MB);
    const { indexes: chosen } = await dta.enumerateGreedy(queries, new Set(), 1000, candidates());
    return chosen.size;
  }

  try {
    // The first round (four evaluations, 40 s) exceeds 15 s: one index
    await expect(indexesChosen(15)).resolves.toBe(1);
    // A limit not reached keeps adding indexes
    await expect(indexesChosen(100_000)).resolves.toBe(4);
  } finally {
    vi.restoreAllMocks();
  }
});

test('greedy enumeration treats equal candidates as one and never re-adds a chosen index', async () => {
  const dta = createAdvisor();
  vi.spyOn(dta, 'evaluateConfigurationCost').mockImplementation((_queries, config) =>
    Promise.resolve(config.length === 0 ? 100 : 10)
  );
  vi.spyOn(dta, 'estimateIndexSize').mockResolvedValue(1024);
  vi.spyOn(dta, 'getTableSize').mockResolvedValue(MB);

  const queries = [await queryWeight('SELECT * FROM test_table WHERE col1 = 1')];
  const twin = indexCandidate('test_table', ['col1']);
  const candidates = new Set([twin, indexCandidate('test_table', ['col1'])]);

  const { indexes: chosen, cost } = await dta.enumerateGreedy(queries, new Set(), 100, candidates);
  expect([...chosen].map((idx) => idx.index.definition)).toEqual([twin.index.definition]);
  expect(cost).toBe(10);

  const { indexes: again } = await dta.enumerateGreedy(
    queries,
    new Set([twin]),
    10,
    new Set([indexCandidate('test_table', ['col1'])])
  );
  expect(again.size).toBe(1);
});

test('greedy enumeration picks the larger improvement whatever the candidate order', async () => {
  const small = indexCandidate('test_table', ['col1']);
  const large = indexCandidate('test_table', ['col2']);
  const queries = [await queryWeight('SELECT * FROM test_table WHERE col1 = 1 AND col2 = 2')];

  function chosen(candidates: IndexCandidate[]) {
    // No budget, so the larger index is allowed
    const dta = new DatabaseTuningAdvisor(createDriver(), { maxRuntimeSeconds: 60 });
    // The large index lowers the cost more and still lowers the objective, but less than the small one does.
    vi.spyOn(dta, 'evaluateConfigurationCost').mockImplementation((_queries, config) => {
      if (config.includes(large.index)) {
        return Promise.resolve(500);
      }
      return Promise.resolve(config.includes(small.index) ? 700 : 1000);
    });
    vi.spyOn(dta, 'estimateIndexSize').mockImplementation((_table, columns) =>
      Promise.resolve(columns[0] === 'col2' ? 20 * MB : MB)
    );
    vi.spyOn(dta, 'getTableSize').mockResolvedValue(50 * MB);
    return dta.enumerateGreedy(queries, new Set(), 1000, new Set(candidates));
  }

  await expect(chosen([small, large])).resolves.toEqual({ indexes: new Set([large]), cost: 500 });
  await expect(chosen([large, small])).resolves.toEqual({ indexes: new Set([large]), cost: 500 });
});

test('greedy enumeration picks the smallest of the candidates that tie on cost', async () => {
  const dta = new DatabaseTuningAdvisor(createDriver(), { maxRuntimeSeconds: 60 });
  vi.spyOn(dta, 'evaluateConfigurationCost').mockImplementation((_queries, config) =>
    Promise.resolve(config.length > 0 ? 700 : 1000)
  );
  vi.spyOn(dta, 'estimateIndexSize').mockImplementation((_table, columns) => Promise.resolve(MB * columns.length));
  vi.spyOn(dta, 'getTableSize').mockResolvedValue(50 * MB);

  const queries = [await queryWeight('SELECT * FROM test_table WHERE a = 1')];
  const narrow = indexCandidate('test_table', ['a']);
  // The search visits candidates in key order, where every wide key sorts before the narrow one, so first-visited
  // would pick a wide index.
  const wide = Array.from({ length: 8 }, (_, i) => indexCandidate('test_table', ['a', `pad${i}`]));

  await expect(dta.enumerateGreedy(queries, new Set(), 1000, new Set([...wide, narrow]))).resolves.toEqual({
    indexes: new Set([narrow]),
    cost: 700,
  });
});

test('greedy enumeration picks the same of two equal candidates whatever their order', async () => {
  const first = indexCandidate('test_table', ['col_a']);
  const second = indexCandidate('test_table', ['col_b']);
  const queries = [await queryWeight('SELECT * FROM test_table WHERE col_a = 1 AND col_b = 2')];

  function chosen(candidates: IndexCandidate[]) {
    const dta = new DatabaseTuningAdvisor(createDriver(), { maxRuntimeSeconds: 60 });
    // Either index lowers the cost equally, at the same size; both together lower it no further.
    vi.spyOn(dta, 'evaluateConfigurationCost').mockImplementation((_queries, config) =>
      Promise.resolve(config.length > 0 ? 700 : 1000)
    );
    vi.spyOn(dta, 'estimateIndexSize').mockResolvedValue(MB);
    vi.spyOn(dta, 'getTableSize').mockResolvedValue(50 * MB);
    return dta.enumerateGreedy(queries, new Set(), 1000, new Set(candidates));
  }

  await expect(chosen([first, second])).resolves.toEqual({ indexes: new Set([first]), cost: 700 });
  await expect(chosen([second, first])).resolves.toEqual({ indexes: new Set([first]), cost: 700 });
});

test('greedy enumeration of a workload the planner costs at zero recommends no index', async () => {
  const dta = createAdvisor();
  vi.spyOn(dta, 'evaluateConfigurationCost').mockResolvedValue(0);
  vi.spyOn(dta, 'getTableSize').mockResolvedValue(MB);

  const queries = [await queryWeight('SELECT * FROM test_table WHERE col1 = 1')];
  const candidates = new Set([indexCandidate('test_table', ['col1'])]);

  await expect(dta.enumerateGreedy(queries, new Set(), 0, candidates)).resolves.toEqual({
    indexes: new Set(),
    cost: 0,
  });
});

test('greedy enumeration recommends an index that brings the workload cost to zero and stops there', async () => {
  const dta = createAdvisor();
  const toZero = indexCandidate('test_table', ['col1']);
  const toHalf = indexCandidate('test_table', ['col2']);
  vi.spyOn(dta, 'evaluateConfigurationCost').mockImplementation((_queries, config) => {
    if (config.includes(toZero.index)) {
      return Promise.resolve(0);
    }
    return Promise.resolve(config.includes(toHalf.index) ? 50 : 100);
  });
  vi.spyOn(dta, 'estimateIndexSize').mockResolvedValue(1024);
  vi.spyOn(dta, 'getTableSize').mockResolvedValue(MB);

  const queries = [await queryWeight('SELECT * FROM test_table WHERE col1 = 1')];

  await expect(dta.enumerateGreedy(queries, new Set(), 100, new Set([toZero, toHalf]))).resolves.toEqual({
    indexes: new Set([toZero]),
    cost: 0,
  });
});

test('a workload the planner costs at zero is reported with a zero base cost', async () => {
  const dta = createAdvisor();
  vi.spyOn(dta, 'evaluateConfigurationCost').mockResolvedValue(0);
  vi.spyOn(dta, 'estimateIndexSize').mockResolvedValue(1024);

  const queries = [await queryWeight('SELECT * FROM test_table WHERE col1 = 1')];
  const config: IndexConfiguration = { indexes: new Set([indexCandidate('test_table', ['col1'])]), cost: 0 };
  const [recommendation] = await dta.formatRecommendations(queries, config);

  expect(recommendation?.individualBaseCost).toBe(0);
  expect(recommendation?.progressiveBaseCost).toBe(0);
});

test('explain plan diff reports the change from a sequential to an index scan', () => {
  const beforePlan = {
    Plan: {
      'Node Type': 'Aggregate',
      Strategy: 'Plain',
      'Startup Cost': 300_329.67,
      'Total Cost': 300_329.68,
      'Plan Rows': 1,
      'Plan Width': 32,
      Plans: [
        {
          'Node Type': 'Seq Scan',
          'Relation Name': 'users',
          Alias: 'users',
          'Startup Cost': 0,
          'Total Cost': 286_022.64,
          'Plan Rows': 1280,
          'Plan Width': 32,
          Filter: "email LIKE '%example.com'",
        },
      ],
    },
  };
  const afterPlan = {
    Plan: {
      'Node Type': 'Aggregate',
      Strategy: 'Plain',
      'Startup Cost': 17_212.28,
      'Total Cost': 17_212.29,
      'Plan Rows': 1,
      'Plan Width': 32,
      Plans: [
        {
          'Node Type': 'Index Scan',
          'Relation Name': 'users',
          Alias: 'users',
          'Index Name': 'users_email_idx',
          'Startup Cost': 0.43,
          'Total Cost': 17_212,
          'Plan Rows': 1280,
          'Plan Width': 32,
          Filter: "email LIKE '%example.com'",
        },
      ],
    },
  };

  const diffOutput = ExplainPlanArtifact.createPlanDiff(beforePlan, afterPlan);

  expect(diffOutput).toContain('PLAN CHANGES:');
  expect(diffOutput).toContain('Cost:');
  expect(diffOutput).toContain('Seq Scan');
  expect(diffOutput).toContain('Index Scan');
  expect(diffOutput).toContain('→');
  expect(diffOutput).toContain('300329');
  expect(diffOutput).toContain('17212');
  expect(diffOutput).toMatch(PLAN_CHANGE_PATTERN);

  expect(ExplainPlanArtifact.createPlanDiff({}, {})).toBeNull();
  expect(ExplainPlanArtifact.createPlanDiff({ NotAPlan: {} }, { NotAPlan: {} })).toBeNull();
});

test('plan text and plan diff name the index of an index scan', () => {
  const seqPlan = {
    Plan: {
      'Node Type': 'Seq Scan',
      'Relation Name': 'users',
      'Startup Cost': 0,
      'Total Cost': 10,
      'Plan Rows': 1,
      'Plan Width': 4,
    },
  };
  const indexPlan = {
    Plan: {
      'Node Type': 'Index Scan',
      'Relation Name': 'users',
      'Index Name': 'users_email_idx',
      'Startup Cost': 0,
      'Total Cost': 2,
      'Plan Rows': 1,
      'Plan Width': 4,
    },
  };

  expect(ExplainPlanArtifact.fromJsonData(indexPlan).toText()).toContain(
    'Index Scan (Cost: 0.00..2.00) on users using users_email_idx'
  );
  expect(ExplainPlanArtifact.createPlanDiff(seqPlan, indexPlan)).toContain(
    '+→ Index Scan on users using users_email_idx'
  );
});

test('the plan diff counts an index-only scan as a new index scan', () => {
  const seqPlan = {
    Plan: {
      'Node Type': 'Seq Scan',
      'Relation Name': 'users',
      'Startup Cost': 0,
      'Total Cost': 10,
      'Plan Rows': 1,
      'Plan Width': 4,
    },
  };
  const indexOnlyPlan = {
    Plan: {
      'Node Type': 'Index Only Scan',
      'Relation Name': 'users',
      'Index Name': 'users_email_idx',
      'Startup Cost': 0,
      'Total Cost': 2,
      'Plan Rows': 1,
      'Plan Width': 4,
    },
  };

  expect(ExplainPlanArtifact.createPlanDiff(seqPlan, indexOnlyPlan)).toContain('- 1 new index scans used');
});

test('the plan diff does not count a bitmap index scan as a new index scan', () => {
  const seqPlan = {
    Plan: {
      'Node Type': 'Seq Scan',
      'Relation Name': 'users',
      'Startup Cost': 0,
      'Total Cost': 10,
      'Plan Rows': 1,
      'Plan Width': 4,
    },
  };
  const bitmapPlan = {
    Plan: {
      'Node Type': 'Bitmap Heap Scan',
      'Relation Name': 'users',
      'Startup Cost': 0,
      'Total Cost': 4,
      'Plan Rows': 1,
      'Plan Width': 4,
      Plans: [
        {
          'Node Type': 'Bitmap Index Scan',
          'Index Name': 'users_email_idx',
          'Startup Cost': 0,
          'Total Cost': 2,
          'Plan Rows': 1,
          'Plan Width': 0,
        },
      ],
    },
  };

  const diff = ExplainPlanArtifact.createPlanDiff(seqPlan, bitmapPlan);

  expect(diff).toContain('- 1 sequential scans replaced');
  expect(diff).not.toContain('new index scans used');
});

test('validate workload keeps the case of literals and quoted identifiers', async () => {
  const dta = createAdvisor();

  const [parsed] = await dta.validateAndParseWorkload([
    { query: `SELECT * FROM Users WHERE Name = $1 AND "MixedCase" = 'ABC'` },
  ]);

  expect(parsed?.query).toContain(`"MixedCase" = 'ABC'`);
  expect(parsed?.query).toContain('FROM Users WHERE Name = ');
});
