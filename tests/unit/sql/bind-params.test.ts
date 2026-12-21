import { expect, test } from 'vitest';

import { SqlBindParams } from '../../../src/sql/bind-params.ts';
import { CatalogColumns } from '../../../src/sql/catalog-columns.ts';
import { TableAliasVisitor } from '../../../src/sql/column-collector.ts';
import { AstNode, parseSql } from '../../../src/sql/pg-ast.ts';
import type { SqlExecutor } from '../../../src/sql/safe-sql.ts';
import type { Row } from '../../../src/sql/sql-driver.ts';
import { catalogExecutor } from '../../support/catalog.ts';
import { fakeExecutor } from '../../support/fake-executor.ts';

const noDatabase: SqlExecutor = fakeExecutor(() => []);

function bindParams(executor: SqlExecutor): SqlBindParams {
  return new SqlBindParams(executor, new CatalogColumns(executor));
}

/** The columns the catalog has for the tables the analysis tests query. */
const ANALYSIS_CATALOG = {
  users: ['id', 'name', 'age', 'created', 'status'],
  orders: ['id', 'total', 'status', 'amount', 'region', 'created', 'x', 'order_date', 'user_id'],
  t: ['id', 'col'],
  t1: ['id'],
  t2: ['x', 'y'],
};

interface Analysis {
  aliases: Record<string, string>;
  columns: Record<string, string[]>;
  tables: string[];
}

async function analyse(sql: string): Promise<Analysis> {
  const { stmts } = await parseSql(sql);
  const stmt = AstNode.from(stmts[0]?.stmt);
  const aliasVisitor = new TableAliasVisitor();
  aliasVisitor.visit(stmt?.nodes('fromClause'));
  const columns = await bindParams(catalogExecutor(ANALYSIS_CATALOG)).extractColumns(sql);
  return {
    tables: [...aliasVisitor.tables].sort(),
    aliases: Object.fromEntries(aliasVisitor.aliases),
    columns: Object.fromEntries([...columns].map(([table, cols]) => [table, [...cols].sort()])),
  };
}

/** The columns of a statement, compared exactly. */
async function columnsOf(sql: string): Promise<Record<string, string[]>> {
  return (await analyse(sql)).columns;
}

test('a single table with WHERE and ORDER BY collects both columns', async () => {
  await expect(analyse("SELECT * FROM users WHERE name = 'Alice' ORDER BY age")).resolves.toEqual({
    tables: ['users'],
    aliases: {},
    columns: { users: ['age', 'name'] },
  });
});

test('a JOIN resolves aliases for select, ON and WHERE columns', async () => {
  await expect(
    analyse(`
      SELECT u.name, o.order_date
      FROM users u
      JOIN orders o ON u.id = o.user_id
      WHERE o.status = 'pending'
    `)
  ).resolves.toEqual({
    tables: ['orders', 'users'],
    aliases: { u: 'users', o: 'orders' },
    columns: {
      users: ['id', 'name'],
      orders: ['order_date', 'status', 'user_id'],
    },
  });
});

test('a subquery in FROM is scanned and its alias is no table', async () => {
  await expect(
    analyse('SELECT s.id FROM (SELECT id, total FROM orders WHERE total > 10) s WHERE s.id > 5')
  ).resolves.toEqual({
    tables: ['orders'],
    aliases: {},
    columns: { orders: ['id', 'total'] },
  });
});

test('a CTE name is no table and its body is collected', async () => {
  await expect(
    columnsOf('WITH recent AS (SELECT id, total FROM orders WHERE total > 10) SELECT r.id FROM recent r')
  ).resolves.toEqual({ orders: ['id', 'total'] });
});

test('a column after a scalar subquery in the select list is still collected', async () => {
  await expect(
    columnsOf('SELECT (SELECT max(x) FROM t2), u.name FROM users u WHERE u.id = 1 ORDER BY u.created')
  ).resolves.toEqual({ users: ['created', 'id', 'name'], t2: ['x'] });
});

test('GROUP BY, DISTINCT ON and a named window collect their columns', async () => {
  await expect(columnsOf('SELECT count(*) FROM orders GROUP BY status')).resolves.toEqual({ orders: ['status'] });
  await expect(columnsOf('SELECT DISTINCT ON (region) 1 FROM orders')).resolves.toEqual({ orders: ['region'] });
  await expect(
    columnsOf('SELECT sum(x) OVER w FROM orders WINDOW w AS (PARTITION BY region ORDER BY created)')
  ).resolves.toEqual({ orders: ['created', 'region', 'x'] });
});

test('IN (SELECT ...) collects the subquery column under the subquery table', async () => {
  await expect(columnsOf('SELECT id FROM t1 WHERE id IN (SELECT y FROM t2)')).resolves.toEqual({
    t1: ['id'],
    t2: ['y'],
  });
});

test('a correlated reference is credited to the enclosing query table, not to a table named by its alias', async () => {
  await expect(
    columnsOf('SELECT o.a FROM orders o WHERE EXISTS (SELECT 1 FROM items i WHERE i.oid = o.id)')
  ).resolves.toEqual({ orders: ['a', 'id'], items: ['oid'] });
});

test('a table inside a non-recursive CTE body of the same name is the real table', async () => {
  await expect(
    columnsOf('WITH orders AS (SELECT * FROM orders WHERE status = 1) SELECT * FROM orders')
  ).resolves.toEqual({ orders: ['status'] });
});

test('GROUP BY, HAVING and an ORDER BY on a select alias collect the underlying column', async () => {
  await expect(
    analyse(
      `SELECT status AS st, count(*) AS n FROM orders
       WHERE amount > 5 GROUP BY status HAVING count(*) > 1 ORDER BY st`
    )
  ).resolves.toEqual({
    tables: ['orders'],
    aliases: {},
    columns: { orders: ['amount', 'status'] },
  });
});

test('SELECT * collects no columns', async () => {
  await expect(analyse('SELECT * FROM users')).resolves.toEqual({
    tables: ['users'],
    aliases: {},
    columns: {},
  });
});

test('$n placeholders are ignored and the compared columns are collected', async () => {
  await expect(analyse('SELECT id FROM users WHERE id = $1 AND status = $2')).resolves.toEqual({
    tables: ['users'],
    aliases: {},
    columns: { users: ['id', 'status'] },
  });
});

/** Every column the stats tests bind, in the one table `t`; every other query answers with the stats `row`. */
const STATS_CATALOG = { t: ['id', 'price', 'n', 'name', 'größe', 'age', 'span'] };

function statsDriver(row: Row): SqlExecutor {
  return catalogExecutor(STATS_CATALOG, () => [row]);
}

/** Answers each statistics query with the row `stats` holds under its `table.column`, or with none. */
function columnStatsDriver(
  catalog: Readonly<Record<string, readonly string[]>>,
  stats: Readonly<Record<string, Row>>
): SqlExecutor {
  return catalogExecutor(catalog, (query) =>
    Object.entries(stats).flatMap(([key, row]) => {
      const [table, column] = key.split('.');
      return query.includes(`s.tablename = '${table}' AND s.attname = '${column}'`) ? [row] : [];
    })
  );
}

test('columns inside bare SQL/JSON structs are collected', async () => {
  await expect(analyse("SELECT json_value(t.col, '$.a') FROM t WHERE t.id = 1")).resolves.toEqual({
    tables: ['t'],
    aliases: {},
    columns: { t: ['col', 'id'] },
  });
});

const INT8 = { type_schema: 'pg_catalog', type_name: 'int8' };
const FLOAT8 = { type_schema: 'pg_catalog', type_name: 'float8' };
const TEXT = { type_schema: 'pg_catalog', type_name: 'text' };
const TIMESTAMP = { type_schema: 'pg_catalog', type_name: 'timestamp' };
const NO_VALUES = { common_vals: null, common_freqs: null, histogram_bounds: null };

test('a pg_stats integer beyond 2^53 is bound with every digit and cast to its type', async () => {
  const bind = bindParams(
    statsDriver({ ...INT8, common_vals: '{9007199254740993}', common_freqs: [0.5], histogram_bounds: null })
  );
  await expect(bind.replaceParameters('SELECT id FROM t WHERE t.id BETWEEN $1 AND $2')).resolves.toBe(
    `SELECT id FROM t WHERE t.id BETWEEN '8556839292003944'::"pg_catalog"."int8" AND '9457559217478042'::"pg_catalog"."int8"`
  );
});

test('a small pg_stats float is bound as a literal cast to its type', async () => {
  const bind = bindParams(
    statsDriver({ ...FLOAT8, common_vals: '{2e-05}', common_freqs: [0.5], histogram_bounds: null })
  );
  await expect(bind.replaceParameters('SELECT id FROM t WHERE t.price = $1')).resolves.toBe(
    `SELECT id FROM t WHERE t.price = '2e-05'::"pg_catalog"."float8"`
  );
});

test('a NULL most common value is never written; the most frequent non-null value is used', async () => {
  const bind = bindParams(
    statsDriver({ ...INT8, common_vals: '{NULL,1000}', common_freqs: [0.6, 0.4], histogram_bounds: null })
  );
  const result = await bind.replaceParameters('SELECT id FROM t WHERE t.n BETWEEN $1 AND $2');

  expect(result).toBe(`SELECT id FROM t WHERE t.n BETWEEN '950'::"pg_catalog"."int8" AND '1050'::"pg_catalog"."int8"`);
});

test('a quoted array element containing a comma is one literal', async () => {
  const bind = bindParams(
    statsDriver({ ...TEXT, common_vals: '{"a,b",c}', common_freqs: [0.5, 0.3], histogram_bounds: null })
  );
  await expect(bind.replaceParameters('SELECT id FROM t WHERE t.name = $1')).resolves.toBe(
    `SELECT id FROM t WHERE t.name = 'a,b'::"pg_catalog"."text"`
  );
});

test('mismatched common value frequencies still bound from the first common value, not the type default', async () => {
  const bind = bindParams(
    statsDriver({ ...INT8, common_vals: '{1000,2000}', common_freqs: [0.5], histogram_bounds: null })
  );
  const result = await bind.replaceParameters('SELECT id FROM t WHERE t.n BETWEEN $1 AND $2');

  expect(result).toBe(`SELECT id FROM t WHERE t.n BETWEEN '950'::"pg_catalog"."int8" AND '1050'::"pg_catalog"."int8"`);
});

test('a quote in a pg_stats text value cannot end the bound string literal', async () => {
  const bind = bindParams(
    statsDriver({ ...TEXT, common_vals: "{x'; DROP TABLE t; --}", common_freqs: [0.5], histogram_bounds: null })
  );

  const result = await bind.replaceParameters('SELECT id FROM t WHERE t.name = $1');

  expect(result).toContain(`'x''; DROP TABLE t; --'::"pg_catalog"."text"`);
  expect((await parseSql(result)).stmts).toHaveLength(1);
});

test('a BETWEEN on $1 and $2 does not rewrite the prefix of $10', async () => {
  const bind = bindParams(catalogExecutor({ t: ['a', 'b'] }));

  const result = await bind.replaceParameters('SELECT * FROM t WHERE a BETWEEN $1 AND $2 AND b = $10');

  expect(result).toBe('SELECT * FROM t WHERE a BETWEEN 10 AND 100 AND b = 44');
});

test('a numeric column is bound to its middle histogram bound in a range and its first common value in an equality', async () => {
  const bind = bindParams(
    statsDriver({
      type_schema: 'pg_catalog',
      type_name: 'numeric',
      common_vals: '{99.99,49.99}',
      common_freqs: [0.5, 0.3],
      histogram_bounds: '{10,50,100,500}',
    })
  );

  await expect(bind.replaceParameters('SELECT id FROM t WHERE t.price > $1')).resolves.toBe(
    `SELECT id FROM t WHERE t.price > '100'::"pg_catalog"."numeric"`
  );
  await expect(bind.replaceParameters('SELECT id FROM t WHERE t.price = $1')).resolves.toBe(
    `SELECT id FROM t WHERE t.price = '99.99'::"pg_catalog"."numeric"`
  );
});

test('a timestamp column is bound to a later date in a range than in an equality', async () => {
  const bind = bindParams(columnStatsDriver({ t: ['created'] }, { 't.created': { ...TIMESTAMP, ...NO_VALUES } }));

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE created > $1')).resolves.toBe(
    "SELECT 1 FROM t WHERE created > '2023-01-15'"
  );
  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE created < $1')).resolves.toBe(
    "SELECT 1 FROM t WHERE created < '2023-01-15'"
  );
  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE created = $1')).resolves.toBe(
    "SELECT 1 FROM t WHERE created = '2023-01-01'"
  );
});

test('a boolean column is bound to true', async () => {
  const bind = bindParams(
    columnStatsDriver(
      { t: ['active'] },
      { 't.active': { ...NO_VALUES, type_schema: 'pg_catalog', type_name: 'bool', common_vals: '{f,t}' } }
    )
  );

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE active = $1')).resolves.toBe(
    'SELECT 1 FROM t WHERE active = true'
  );
});

test('a LIKE parameter is bound to a pattern, not to a common value', async () => {
  const bind = bindParams(
    statsDriver({ ...TEXT, common_vals: '{John,Alice}', common_freqs: [0.5, 0.3], histogram_bounds: null })
  );

  await expect(bind.replaceParameters('SELECT id FROM t WHERE name LIKE $1')).resolves.toBe(
    "SELECT id FROM t WHERE name LIKE '%test%'"
  );
});

test('each parameter of a join is bound from the statistics of its own column', async () => {
  const bind = bindParams(
    columnStatsDriver(
      { users: ['id', 'name', 'status'], orders: ['id', 'user_id', 'amount', 'order_date'] },
      {
        'users.status': { ...NO_VALUES, ...TEXT, common_vals: '{active,inactive}', common_freqs: [0.6, 0.4] },
        'orders.amount': { ...NO_VALUES, ...FLOAT8, common_vals: '{99.99}', histogram_bounds: '{10,50,100}' },
        'orders.order_date': { ...NO_VALUES, ...TIMESTAMP },
      }
    )
  );

  const result = await bind.replaceParameters(`
    SELECT u.name, o.amount
    FROM users u
    JOIN orders o ON u.id = o.user_id
    WHERE u.status = $1
    AND o.amount BETWEEN $2 AND $3
    AND o.order_date > $4`);

  expect(result).toBe(`
    SELECT u.name, o.amount
    FROM users u
    JOIN orders o ON u.id = o.user_id
    WHERE u.status = 'active'::"pg_catalog"."text"
    AND o.amount BETWEEN '10'::"pg_catalog"."float8" AND '100'::"pg_catalog"."float8"
    AND o.order_date > '2023-01-15'`);
});

test('a statement whose columns are not collected gets values guessed from the column names', async () => {
  const bind = bindParams(noDatabase);

  await expect(bind.replaceParameters('DELETE FROM users WHERE id = $1')).resolves.toBe(
    'DELETE FROM users WHERE id = 46'
  );
  await expect(
    bind.replaceParameters(
      'DELETE FROM users WHERE status = $1 AND created_at > $2 AND name LIKE $3 AND age BETWEEN $4 AND $5'
    )
  ).resolves.toBe(
    "DELETE FROM users WHERE status = 'active' AND created_at > '2023-01-01' AND name like '%' AND age BETWEEN 10 AND 100"
  );
});

test('a column name with regex metacharacters is bound from its statistics', async () => {
  const bind = bindParams(
    columnStatsDriver({ t: ['a+b'] }, { 't.a+b': { ...NO_VALUES, ...TEXT, common_vals: '{x}', common_freqs: [0.5] } })
  );

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE "a+b" = $1')).resolves.toBe(
    `SELECT 1 FROM t WHERE "a+b" = 'x'::"pg_catalog"."text"`
  );
});

test('a parameter is not bound from a column whose name ends the compared column name', async () => {
  const bind = bindParams(
    columnStatsDriver(
      { t: ['id', 'user_id'] },
      {
        't.id': { ...NO_VALUES, ...INT8, common_vals: '{1}', common_freqs: [0.5] },
        't.user_id': { ...NO_VALUES, ...INT8, common_vals: '{2}', common_freqs: [0.5] },
      }
    )
  );

  await expect(bind.replaceParameters('SELECT id FROM t WHERE user_id = $1')).resolves.toBe(
    `SELECT id FROM t WHERE user_id = '2'::"pg_catalog"."int8"`
  );
});

test('a parameter compared with no plain column gets a generic value, not one from another column', async () => {
  const bind = bindParams(statsDriver({ ...INT8, common_vals: '{1000}', common_freqs: [0.5], histogram_bounds: null }));

  await expect(bind.replaceParameters('SELECT id FROM t WHERE lower(name) = $1')).resolves.toBe(
    'SELECT id FROM t WHERE lower(name) = 44'
  );
});

test('a non-ASCII column in a BETWEEN is resolved to its statistics', async () => {
  const bind = bindParams(
    statsDriver({
      ...INT8,
      common_vals: '{1000}',
      common_freqs: [0.5],
      histogram_bounds: null,
    })
  );

  const result = await bind.replaceParameters('SELECT * FROM t WHERE größe BETWEEN $1 AND $2');

  expect(result).toBe(`SELECT * FROM t WHERE größe BETWEEN '950'::"pg_catalog"."int8" AND '1050'::"pg_catalog"."int8"`);
});

test('a BETWEEN column written in upper case is resolved to its statistics', async () => {
  const bind = bindParams(
    statsDriver({
      ...INT8,
      common_vals: '{1000}',
      common_freqs: [0.5],
      histogram_bounds: null,
    })
  );

  const result = await bind.replaceParameters('SELECT * FROM t WHERE AGE BETWEEN $1 AND $2');

  expect(result).toBe(`SELECT * FROM t WHERE AGE BETWEEN '950'::"pg_catalog"."int8" AND '1050'::"pg_catalog"."int8"`);
});

test('an int2 BETWEEN bound is clamped to the type range', async () => {
  const bind = bindParams(
    statsDriver({
      type_schema: 'pg_catalog',
      type_name: 'int2',
      common_vals: '{32767}',
      common_freqs: [0.5],
      histogram_bounds: null,
    })
  );

  const result = await bind.replaceParameters('SELECT * FROM t WHERE t.n BETWEEN $1 AND $2');

  expect(result).toBe(
    `SELECT * FROM t WHERE t.n BETWEEN '31129'::"pg_catalog"."int2" AND '32767'::"pg_catalog"."int2"`
  );
});

test('a statistics value containing a placeholder is not rescanned', async () => {
  const bind = bindParams(statsDriver({ ...TEXT, common_vals: '{a$5b}', common_freqs: [0.5], histogram_bounds: null }));

  const result = await bind.replaceParameters('SELECT * FROM t WHERE t.name BETWEEN $1 AND $2 AND t.id = $3');

  expect(result.split(`'a$5b'::"pg_catalog"."text"`)).toHaveLength(4);
  expect(result).not.toContain('sample_value');
});

test('an interval column gets an interval value, typed from its statistics when it has them', async () => {
  const bind = bindParams(
    statsDriver({
      type_schema: 'pg_catalog',
      type_name: 'interval',
      common_vals: '{"1 day","3 days"}',
      common_freqs: [0.6, 0.4],
      histogram_bounds: null,
    })
  );

  await expect(bind.replaceParameters('SELECT * FROM t WHERE t.span = $1')).resolves.toBe(
    `SELECT * FROM t WHERE t.span = '1 day'::"pg_catalog"."interval"`
  );
});

test('BETWEEN and AND keep the case and spacing they were written in', async () => {
  const bind = bindParams(noDatabase);

  const result = await bind.replaceParameters('SELECT * FROM t WHERE a BETWEEN  $1\n  AND $2');

  expect(result).toBe('SELECT * FROM t WHERE a BETWEEN  10\n  AND 100');
});

test('a BETWEEN column qualified by the relname of a schema-qualified table is bound from its statistics', async () => {
  const row = { type_schema: 'pg_catalog', type_name: 'int8', common_vals: '{1000}', common_freqs: [0.5] };
  const bind = bindParams(
    catalogExecutor({ 's.t': ['n'] }, () => [{ ...row, histogram_bounds: null }], {
      canonical: { 's.t': 's.t' },
      schemas: { 's.t': 's' },
    })
  );

  await expect(bind.replaceParameters('SELECT 1 FROM s.t WHERE t.n BETWEEN $1 AND $2')).resolves.toBe(
    `SELECT 1 FROM s.t WHERE t.n BETWEEN '950'::"pg_catalog"."int8" AND '1050'::"pg_catalog"."int8"`
  );
});
