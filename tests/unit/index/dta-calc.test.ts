import { beforeAll, expect, test, vi } from 'vitest';

import { diffPlanTrees, ExplainPlanArtifact, PlanNode } from '../../../src/artifacts.ts';
import type { DatabaseTuningAdvisorOptions } from '../../../src/index/dta-calc.ts';
import { DatabaseTuningAdvisor } from '../../../src/index/dta-calc.ts';
import type {
  IndexConfiguration,
  IndexCandidate,
  QueryWeight,
  SkippedQuery,
} from '../../../src/index/index-opt-base.ts';
import { indexCandidate } from '../../../src/index/index-opt-base.ts';
import { CellError } from '../../../src/sql/cells.ts';
import { AstNode, loadParser, parseSql } from '../../../src/sql/pg-ast.ts';
import { QueryValidationError } from '../../../src/sql/query-validator.ts';
import type { SqlExecutor } from '../../../src/sql/safe-sql.ts';
import type { Row } from '../../../src/sql/sql-driver.ts';
import { catalogExecutor, catalogRows, isCatalogQuery } from '../../support/catalog.ts';
import { fakeExecutor, sentQueries } from '../../support/fake-executor.ts';
import { databaseError } from '../../support/fake-pool.ts';

const PLAN_CHANGE_PATTERN = /sequential scans replaced|new index scans/u;
const MB = 1024 * 1024;

type QueryHandler = (query: string) => Row[] | undefined;

beforeAll(async () => {
  await loadParser();
});

function rows(...items: Row[]): Row[] {
  return items;
}

/** The EXPLAIN result of a one-node plan. */
function explainRows(totalCost: number | string): Row[] {
  const plan = {
    'Node Type': 'Seq Scan',
    'Startup Cost': 0,
    'Total Cost': totalCost,
    'Plan Rows': 10,
    'Plan Width': 4,
  };
  return rows({ 'QUERY PLAN': [{ Plan: plan }] });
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

function createAdvisor(driver: SqlExecutor = createDriver(), options: DatabaseTuningAdvisorOptions = {}) {
  return new DatabaseTuningAdvisor(driver, {
    budgetMb: 10,
    maxRuntimeSeconds: 60,
    ...options,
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

async function queryWeight(query: string, weight = 1): Promise<QueryWeight> {
  return { query, stmt: await parseStatement(query), weight };
}

function tableColumns(indexes: readonly IndexCandidate[]) {
  return indexes.map((idx) => [idx.index.table, [...idx.index.columns]]);
}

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

/** A pg_stats row of a column of users, as the distinct value lookup returns it. */
function distinct(columnName: string, nDistinct: number, reltuples = 10_000): Row {
  return { table_key: 'users', column_name: columnName, n_distinct: nDistinct, reltuples };
}

/** A driver with every column of users a short integer column, and `stats` as its distinct value figures. */
function usersDriver(stats: Row[] = []) {
  const column = (name: string): Row => ({
    table_name: 'users',
    column_name: name,
    data_type: 'integer',
    character_maximum_length: null,
    avg_width: 4,
    potential_long_text: false,
  });
  return createDriver((query) => (query.includes('n_distinct') ? stats : CATALOG.users.map(column)));
}

async function usersCandidates(...queries: string[]): Promise<(string | string[])[][]> {
  return await candidatesWith({}, queries);
}

/** The candidates for `queries` (SQL of weight 1, or weighted queries). */
async function candidatesWith(
  options: DatabaseTuningAdvisorOptions,
  queries: readonly (string | QueryWeight)[],
  driver: SqlExecutor = usersDriver()
): Promise<(string | string[])[][]> {
  const dta = createAdvisor(driver, options);
  const weights = await Promise.all(
    queries.map(async (query) => (typeof query === 'string' ? await queryWeight(query) : query))
  );
  return tableColumns(await dta.generateCandidates(weights));
}

test('generate candidates leave out a column that fewer queries than minColumnUsage read', async () => {
  await expect(
    candidatesWith({ minColumnUsage: 2 }, [
      'SELECT 1 FROM users WHERE name = 1 AND age = 2',
      'SELECT 1 FROM users WHERE name = 3',
    ])
  ).resolves.toEqual([['users', ['name']]]);
});

test('generate candidates puts filter columns before ORDER BY-only columns', async () => {
  // The select list names age first, so the query walk meets it before status.
  await expect(usersCandidates("SELECT age FROM users WHERE status = 'active' ORDER BY age")).resolves.toEqual([
    ['users', ['status']],
    ['users', ['age']],
    ['users', ['status', 'age']],
  ]);
});

test('generate candidates puts range filter columns before ORDER BY-only columns', async () => {
  // By name alone, age would lead.
  await expect(usersCandidates("SELECT * FROM users WHERE status > 'a' ORDER BY age")).resolves.toContainEqual([
    'users',
    ['status', 'age'],
  ]);
});

test('generate candidates puts equality filter columns before range filter columns', async () => {
  // By name alone, age would lead.
  await expect(usersCandidates("SELECT * FROM users WHERE age > 30 AND status = 'active'")).resolves.toContainEqual([
    'users',
    ['status', 'age'],
  ]);
});

test('generate candidates order tied columns without statistics by name, whatever the order of the queries', async () => {
  const queries = ["SELECT * FROM users WHERE status = 'active'", 'SELECT * FROM users WHERE age = 30'];

  await expect(usersCandidates(...queries)).resolves.toContainEqual(['users', ['age', 'status']]);
  await expect(usersCandidates(...queries.toReversed())).resolves.toContainEqual(['users', ['age', 'status']]);
});

test('generate candidates order a column as a range when heavier queries read it as one', async () => {
  const queries = [
    await queryWeight('SELECT * FROM users WHERE age = 5', 1),
    await queryWeight("SELECT * FROM users WHERE status = 'x' AND age > 30", 10),
  ];

  await expect(candidatesWith({}, queries)).resolves.toContainEqual(['users', ['status', 'age']]);
});

test('generate candidates treat a column as an equality when equal weight reads it as one and as a range', async () => {
  // As a range, age would follow status.
  await expect(
    usersCandidates("SELECT * FROM users WHERE status = 'active' AND age > 30", 'SELECT * FROM users WHERE age = 5')
  ).resolves.toContainEqual(['users', ['age', 'status']]);
});

test('generate candidates add up the weight of the queries that give a column a role', async () => {
  const queries = [
    await queryWeight('SELECT * FROM users WHERE age = 1', 6),
    await queryWeight('SELECT * FROM users WHERE age = 2', 6),
    await queryWeight('SELECT * FROM users WHERE age > 1', 10),
    await queryWeight("SELECT * FROM users WHERE status = 'x'", 1),
  ];

  // As a range, age would follow status.
  await expect(candidatesWith({}, queries)).resolves.toContainEqual(['users', ['age', 'status']]);
});

test('generate candidates put a heavier column before tied ones with more distinct values', async () => {
  const driver = usersDriver([distinct('age', 5), distinct('status', 100)]);
  const queries = [
    await queryWeight('SELECT * FROM users WHERE id = 1', 10),
    await queryWeight("SELECT * FROM users WHERE age = 1 AND status = 'x'", 1),
  ];

  await expect(candidatesWith({}, queries, driver)).resolves.toContainEqual(['users', ['id', 'status', 'age']]);
});

test('generate candidates put the ORDER BY column with more query weight first', async () => {
  const queries = [
    await queryWeight('SELECT * FROM users ORDER BY age', 1),
    await queryWeight('SELECT * FROM users ORDER BY status', 10),
  ];

  await expect(candidatesWith({}, queries)).resolves.toContainEqual(['users', ['status', 'age']]);
});

test('generate candidates put the column with more query weight first, over all its queries and roles', async () => {
  const age = await queryWeight('SELECT * FROM users WHERE age = 1', 10);
  const status = "SELECT * FROM users WHERE status = 'x'";

  await expect(
    candidatesWith({}, [age, await queryWeight(status, 6), await queryWeight(`${status} AND id = 1`, 6)])
  ).resolves.toContainEqual(['users', ['status', 'age']]);
  // 10 as an equality and 4 as a range.
  await expect(
    candidatesWith({}, [age, await queryWeight('SELECT * FROM users WHERE age > 1', 4), await queryWeight(status, 12)])
  ).resolves.toContainEqual(['users', ['age', 'status']]);
});

test('generate candidates put the tied column with more distinct values first', async () => {
  // A negative figure is a fraction of 10,000 rows; age has none. The last row of a column is the table's own.
  const driver = usersDriver([
    distinct('email', 5000),
    distinct('email', 3),
    distinct('id', -1),
    distinct('name', 500),
    distinct('status', -0.01),
  ]);

  await expect(
    candidatesWith(
      { maxIndexWidth: 5 },
      ["SELECT * FROM users WHERE age = 1 AND email = 'x' AND id = 2 AND name = 'z' AND status = 'y'"],
      driver
    )
  ).resolves.toContainEqual(['users', ['id', 'name', 'status', 'email', 'age']]);
});

test('generate candidates put a fraction of an unknown number of rows before a count', async () => {
  const driver = usersDriver([distinct('age', 100, -1), distinct('id', -0.2, -1), distinct('status', -1, -1)]);

  await expect(
    candidatesWith({}, ["SELECT * FROM users WHERE age > 1 AND id > 2 AND status > 'y'"], driver)
  ).resolves.toContainEqual(['users', ['status', 'id', 'age']]);
});

test('generate candidates read no distinct values when no filter columns tie', async () => {
  const driver = usersDriver([distinct('age', 1), distinct('status', 100)]);
  const queries = [
    'SELECT * FROM users WHERE id = 1 AND created > 1 ORDER BY status, age',
    await queryWeight("SELECT * FROM users WHERE email = 'x'", 2),
  ];

  await expect(candidatesWith({}, queries, driver)).resolves.toContainEqual(['users', ['id', 'age', 'status']]);
  expect(sentQueries(driver.executeResultSet).filter((query) => query.includes('n_distinct'))).toEqual([]);
});

test('generate candidates give a column no weight for the queries that only select it', async () => {
  const queries = [
    await queryWeight("SELECT * FROM users WHERE status = 'x'", 1),
    await queryWeight('SELECT status FROM users', 10),
    await queryWeight('SELECT * FROM users WHERE age = 5', 5),
  ];

  await expect(candidatesWith({}, queries)).resolves.toContainEqual(['users', ['age', 'status']]);
});

test('generate candidates order the tables of qualified columns before those of unqualified ones', async () => {
  // total is written first, without a qualifier, and belongs to orders.
  await expect(usersCandidates('SELECT 1 FROM orders o, users u WHERE total > 1 AND u.age = 2')).resolves.toEqual([
    ['users', ['age']],
    ['orders', ['total']],
  ]);
});

test('generate candidates leave out a column that no condition on its own table uses', async () => {
  // users.status and users.email are only selected; a condition uses the status of orders.
  await expect(
    usersCandidates("SELECT u.status, u.email FROM users u JOIN orders o ON u.id = o.user_id WHERE o.status = 'x'")
  ).resolves.toEqual([
    ['users', ['id']],
    ['orders', ['status']],
    ['orders', ['user_id']],
    ['orders', ['status', 'user_id']],
  ]);
});

test('generate candidates is fast for a query that selects many columns and filters on one', async () => {
  // The 200 columns have 1.3 million combinations of up to three, too many to check within the test timeout.
  const selected = Array.from({ length: 200 }, (_, index) => `c${index}`).join(', ');
  const query = await queryWeight(`SELECT ${selected} FROM wide WHERE c0 = 1`);

  expect(tableColumns(await createAdvisor().generateCandidates([query]))).toEqual([['wide', ['c0']]]);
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
      return explainRows(query.includes('COSTS TRUE') ? 80 : 100);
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
      return explainRows(query.includes('COSTS TRUE') ? 80 : 100);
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

test.each([
  [
    'Postgres rejects',
    'SELECT * FROM orders WHERE status = 1',
    databaseError('operator does not exist: text = integer', '42883'),
  ],
  [
    'restricted mode refuses',
    'SELECT * FROM orders WHERE status = f(1)',
    new QueryValidationError('Function f is not allowed'),
  ],
  ['the parser cannot read', 'SELEC * FROM orders', null],
  ['a rule replaces with nothing', 'DELETE FROM orders WHERE status = 2', []],
  [
    'a rule adds a NOTIFY to',
    'DELETE FROM orders WHERE status = 3',
    [
      'Notify',
      { Plan: { 'Node Type': 'Seq Scan', 'Total Cost': 1, 'Startup Cost': 0, 'Plan Rows': 1, 'Plan Width': 1 } },
    ],
  ],
])('analyze workload leaves out a query %s and analyzes the others', async (_reason, badQuery, failure) => {
  const goodQuery = "SELECT * FROM users WHERE name = 'x'";
  const driver = createDriver((query) => {
    if (failure && query.includes(badQuery)) {
      if (failure instanceof Error) {
        throw failure;
      }
      return rows({ 'QUERY PLAN': failure });
    }
    if (query.includes('pg_extension')) {
      return rows({ extversion: '1.4.0' });
    }
    if (query.includes('EXPLAIN')) {
      return explainRows(query.includes('COSTS TRUE') ? 80 : 100);
    }
    if (query.includes('pg_catalog.unnest')) {
      return ['users', 'orders'].map((table) => ({
        table_name: table,
        column_name: table === 'users' ? 'name' : 'status',
        data_type: 'integer',
        character_maximum_length: null,
        avg_width: 4,
        potential_long_text: false,
      }));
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

  const session = await createAdvisor(driver).analyzeWorkload({ queryList: [badQuery, goodQuery] });

  expect(session.recommendations.map((r) => [r.index.table, r.index.columns])).toEqual([['users', ['name']]]);
  expect(session.skippedQueries.map(({ query }) => query)).toEqual([badQuery]);
  expect(session.recommendations[0]?.queries).toEqual([goodQuery]);
});

test('analyze workload rejects on a failing database', async () => {
  const driver = createDriver();
  driver.executeResultSet.mockRejectedValue(new Error('HypoPG not available'));
  const dta = createAdvisor(driver);

  await expect(dta.analyzeWorkload({ minCalls: 50, minAvgTimeMs: 5 })).rejects.toThrow('HypoPG not available');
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
    dta.indexExists(candidate.index, [existingDef]),
  ]);
  expect(results).toEqual(testCases.map(([description, , , expected]) => [description, expected]));

  // An existing definition the parser rejects raises instead of counting as no match
  expect(() =>
    dta.indexExists(indexCandidate('users', ['name']).index, ['CREATE INDEX users_name_idx ON users USING btree (name'])
  ).toThrow(/syntax error/u);
});

test('index size estimation handles positive, negative and zero ndistinct', () => {
  const dta = createAdvisor();

  expect(dta.estimateIndexSizeInternal({ totalWidth: 10, totalDistinct: 5 })).toBe(180); // 18.0 * 5.0 * 2.0
  expect(dta.estimateIndexSizeInternal({ totalWidth: 10, totalDistinct: -0.5 })).toBe(36); // 18.0 * 1.0 * 2.0
  expect(dta.estimateIndexSizeInternal({ totalWidth: 10, totalDistinct: 0 })).toBe(36); // 18.0 * 1.0 * 2.0
});

test('an unreadable plan fails the analysis with the problem instead of skipping its query', async () => {
  const driver = createDriver((query) => {
    if (query.includes('pg_extension')) {
      return rows({ extversion: '1.4.0' });
    }
    if (query.includes('pg_stat_user_tables')) {
      return rows({ last_analyze: '2023-01-01 00:00:00+00' });
    }
    return query.includes('EXPLAIN') ? explainRows(query.includes('orders') ? '12.5' : 100) : [];
  });

  await expect(
    createAdvisor(driver).analyzeWorkload({
      queryList: ["SELECT * FROM users WHERE name = 'x'", 'SELECT * FROM orders WHERE user_id = 1'],
    })
  ).rejects.toThrow("Cannot read the explain plan: Expected a number for 'Total Cost'");
});

test('index size estimation fails on NULL column statistics instead of assuming zero width', async () => {
  const dta = createAdvisor(createDriver(() => rows({ total_width: null, total_distinct: 5 })));

  const error = await dta.estimateIndexSize(indexCandidate('users', ['name']).index).catch((error_: unknown) => error_);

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
        // EXPLAIN without indexes
        explainRows(100), // users.name
        explainRows(150), // orders.user_id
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
        rows({ rel_size: 10_000 }), // users table size
        rows({ rel_size: 10_000 }), // orders table size
        // pg_stats for size (users.name, orders.user_id)
        rows({ total_width: 10, total_distinct: 100 }),
        // EXPLAIN with users.name index
        explainRows(50), // users.name
        explainRows(150), // orders.user_id
        rows({ total_width: 8, total_distinct: 50 }),
        // EXPLAIN without orders.user_id index
        explainRows(100), // users.name
        explainRows(75), // orders.user_id
        // EXPLAIN with users.name and orders.user_id indexes
        explainRows(50), // users.name
        explainRows(75), // orders.user_id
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
  vi.spyOn(dta, 'estimateIndexSize').mockImplementation(({ columns }) => {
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
    vi.spyOn(dta, 'estimateIndexSize').mockImplementation(({ columns }) =>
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
  vi.spyOn(dta, 'estimateIndexSize').mockImplementation(({ columns }) => Promise.resolve(MB * columns.length));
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

  const diffOutput = diffPlanTrees(PlanNode.fromJsonData(beforePlan.Plan), PlanNode.fromJsonData(afterPlan.Plan));

  expect(diffOutput).toContain('PLAN CHANGES:');
  expect(diffOutput).toContain('Cost:');
  expect(diffOutput).toContain('Seq Scan');
  expect(diffOutput).toContain('Index Scan');
  expect(diffOutput).toContain('→');
  expect(diffOutput).toContain('300329');
  expect(diffOutput).toContain('17212');
  expect(diffOutput).toMatch(PLAN_CHANGE_PATTERN);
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
  expect(diffPlanTrees(PlanNode.fromJsonData(seqPlan.Plan), PlanNode.fromJsonData(indexPlan.Plan))).toContain(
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

  expect(diffPlanTrees(PlanNode.fromJsonData(seqPlan.Plan), PlanNode.fromJsonData(indexOnlyPlan.Plan))).toContain(
    '- 1 new index scans used'
  );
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

  const diff = diffPlanTrees(PlanNode.fromJsonData(seqPlan.Plan), PlanNode.fromJsonData(bitmapPlan.Plan));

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

test('validate workload keeps a query whose CTE reads the table of the same name', async () => {
  const query = "WITH orders AS (SELECT * FROM orders WHERE status = 'x') SELECT * FROM orders";

  await expect(createAdvisor().validateAndParseWorkload([{ query }])).resolves.toMatchObject([{ query }]);
});

test.each([
  ['only system tables', 'SELECT relname FROM pg_class'],
  ['only a CTE that reads no table', 'WITH c AS (SELECT 1 AS k) SELECT k FROM c'],
])('validate workload skips a query that reads %s', async (_reads, query) => {
  await expect(createAdvisor().validateAndParseWorkload([{ query }])).resolves.toEqual([]);
});

test('validate workload keeps writes to user tables and leaves out writes that read no user table', async () => {
  const update = "UPDATE users SET name = 'a' WHERE id = 1";
  const remove = 'DELETE FROM users WHERE id = 1';
  const merge = 'MERGE INTO users USING orders ON users.id = orders.id WHEN MATCHED THEN DELETE';
  const copy = 'INSERT INTO users (name) SELECT status FROM orders';
  const skipped: SkippedQuery[] = [];

  const parsed = await createAdvisor().validateAndParseWorkload(
    [
      { query: "INSERT INTO users (name) VALUES ('a')" },
      { query: "UPDATE pg_settings SET setting = 'a' WHERE name = 'b'" },
      { query: update },
      { query: remove },
      { query: merge },
      { query: copy },
    ],
    skipped
  );

  expect(parsed.map(({ query }) => query)).toEqual([update, remove, merge, copy]);
  expect(skipped).toEqual([]);
});
