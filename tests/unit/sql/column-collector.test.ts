import { beforeAll, expect, test } from 'vitest';

import { CatalogColumns } from '../../../src/sql/catalog-columns.ts';
import type { ColumnUsage } from '../../../src/sql/column-collector.ts';
import { collectColumns } from '../../../src/sql/column-collector.ts';
import { AstNode, loadParser, parseSql } from '../../../src/sql/pg-ast.ts';
import { catalogExecutor } from '../../support/catalog.ts';

beforeAll(async () => {
  await loadParser();
});

interface Columns {
  conditions: Record<string, string[]>;
  used: Record<string, string[]>;
}

function toRecord(columns: ReadonlyMap<string, ReadonlySet<string>>): Record<string, string[]> {
  return Object.fromEntries([...columns].map(([table, cols]) => [table, [...cols].sort()]));
}

/** The column usage of a statement, with unqualified columns placed through `catalog`. */
async function usageOf(sql: string, catalog: Record<string, string[]> = {}): Promise<ColumnUsage> {
  const { stmts } = await parseSql(sql);
  const stmt = AstNode.from(stmts[0]?.stmt);
  if (!stmt) {
    throw new Error(`no statement in ${sql}`);
  }
  return await collectColumns(stmt, new CatalogColumns(catalogExecutor(catalog)));
}

/** The used and condition columns of a statement, sorted by column name. */
async function columnsOf(sql: string, catalog: Record<string, string[]> = {}): Promise<Columns> {
  const usage = await usageOf(sql, catalog);
  return { used: toRecord(usage.used), conditions: toRecord(usage.conditions) };
}

test('only the columns of WHERE count as conditions', async () => {
  await expect(
    columnsOf("SELECT hobby FROM users WHERE name = 'Alice' AND age > 25", { users: ['hobby', 'name', 'age'] })
  ).resolves.toEqual({
    used: { users: ['age', 'hobby', 'name'] },
    conditions: { users: ['age', 'name'] },
  });
});

test('JOIN conditions count as conditions', async () => {
  await expect(
    columnsOf(`
      SELECT u.name, o.order_date
      FROM users u
      JOIN orders o ON u.id = o.user_id
      WHERE o.status = 'pending' AND u.active = true
    `)
  ).resolves.toEqual({
    used: { users: ['active', 'id', 'name'], orders: ['order_date', 'status', 'user_id'] },
    conditions: { users: ['active', 'id'], orders: ['status', 'user_id'] },
  });
});

test('a correlated reference in a condition is credited to the enclosing query table', async () => {
  const { conditions } = await columnsOf(
    'SELECT o.a FROM orders o WHERE EXISTS (SELECT 1 FROM items i WHERE i.oid = o.id)'
  );

  expect(conditions).toEqual({ orders: ['id'], items: ['oid'] });
});

test('a correlated reference two levels down is credited to the outermost table', async () => {
  const { conditions } = await columnsOf(`
    SELECT a.x FROM a
    WHERE EXISTS (
      SELECT 1 FROM b
      WHERE b.a_id = a.id AND EXISTS (SELECT 1 FROM c WHERE c.b_id = b.id AND c.k = a.k)
    )
  `);

  expect(conditions).toEqual({ a: ['id', 'k'], b: ['a_id', 'id'], c: ['b_id', 'k'] });
});

test('column aliases in HAVING and ORDER BY count as the columns they name', async () => {
  await expect(
    columnsOf(`
      SELECT u.name, u.age, COUNT(o.id) as order_count , o.order_date as begin_order_date, o.status as order_status
      FROM users u
      LEFT JOIN orders o ON u.id = o.user_id
      WHERE u.status = 'active'
      GROUP BY u.name
      HAVING order_count > 5
      ORDER BY order_count DESC
    `)
  ).resolves.toEqual({
    used: { users: ['age', 'id', 'name', 'status'], orders: ['id', 'order_date', 'status', 'user_id'] },
    // o.id comes from HAVING COUNT(o.id) > 5; order_count itself is no column
    conditions: { users: ['id', 'status'], orders: ['id', 'user_id'] },
  });
});

test('a complex query with aliases in several conditions collects the underlying columns', async () => {
  await expect(
    columnsOf(`
      SELECT
          u.name,
          u.email,
          EXTRACT(YEAR FROM u.created_at) as join_year,
          COUNT(o.id) as order_count,
          SUM(o.total) as revenue
      FROM users u
      LEFT JOIN orders o ON u.id = o.user_id
      WHERE u.status = 'active' AND join_year > 2020
      GROUP BY u.name, u.email, join_year
      HAVING order_count > 10 AND revenue > 1000
      ORDER BY revenue DESC
    `)
  ).resolves.toEqual({
    used: { users: ['created_at', 'email', 'id', 'name', 'status'], orders: ['id', 'total', 'user_id'] },
    conditions: { users: ['created_at', 'id', 'status'], orders: ['id', 'total', 'user_id'] },
  });
});

test('condition columns of a comma join are attributed to their tables', async () => {
  const { conditions } = await columnsOf(`
    SELECT u.name, o.order_date
    FROM users u, orders o
    WHERE o.status = 'pending' AND u.active = true
  `);

  expect(conditions).toEqual({ users: ['active'], orders: ['status'] });
});

test('ORDER BY columns count as conditions but not as filters', async () => {
  const { conditions, filters } = await usageOf(`
    SELECT u.name, o.order_date, o.amount
    FROM orders o
    JOIN users u ON o.user_id = u.id
    WHERE o.status = 'completed'
    ORDER BY o.order_date DESC
  `);

  expect(toRecord(conditions)).toEqual({ users: ['id'], orders: ['order_date', 'status', 'user_id'] });
  expect(toRecord(filters)).toEqual({ users: ['id'], orders: ['status', 'user_id'] });
});

test('only columns a filter compares with =, IN or = ANY count as equalities', async () => {
  const { equalities } = await usageOf(`
    SELECT o.total
    FROM orders o
    JOIN users u ON u.id = o.user_id
    WHERE o.status IN ('a', 'b') AND o.region = ANY ('{x}') AND o.shop IN (SELECT s.id FROM shops s)
      AND o.total > 10 AND lower(o.code) = 'x' AND o.kind <> 'x' AND o.tag NOT IN ('x')
    ORDER BY o.created = o.updated
  `);

  expect(toRecord(equalities)).toEqual({ users: ['id'], orders: ['region', 'shop', 'status', 'user_id'] });
});

test('a column alias compared for equality counts its expression as a filter but not as an equality', async () => {
  const { filters, equalities } = await usageOf(
    'SELECT o.user_id, COUNT(o.id) AS order_count FROM orders o GROUP BY o.user_id HAVING order_count = 5'
  );

  expect(toRecord(filters)).toEqual({ orders: ['id'] });
  expect(toRecord(equalities)).toEqual({});
});

test('a column alias in HAVING counts as a filter and one in ORDER BY does not', async () => {
  const { filters } = await usageOf(`
    SELECT o.user_id, COUNT(o.id) AS order_count, MAX(o.total) AS top
    FROM orders o
    GROUP BY o.user_id
    HAVING order_count > 5
    ORDER BY top DESC
  `);

  expect(toRecord(filters)).toEqual({ orders: ['id'] });
});

test('an ORDER BY on a column alias counts as the column it names', async () => {
  const { conditions } = await columnsOf(`
    SELECT u.name, COUNT(o.id) as order_count
    FROM users u
    LEFT JOIN orders o ON u.id = o.user_id
    WHERE u.status = 'active'
    GROUP BY u.name
    ORDER BY order_count DESC
  `);

  // o.id comes from ORDER BY order_count, which is COUNT(o.id)
  expect(conditions).toEqual({ users: ['id', 'status'], orders: ['id', 'user_id'] });
});

test('the ON conditions of a three-way join count as conditions', async () => {
  const { conditions } = await columnsOf(`
    SELECT a.x FROM a
    JOIN b ON a.id = b.a_id
    JOIN c ON b.id = c.b_id
  `);

  expect(conditions).toEqual({ a: ['id'], b: ['a_id', 'id'], c: ['b_id'] });
});

test('a subquery select list is no condition of the outer table', async () => {
  const { conditions } = await columnsOf(`
    SELECT u.name FROM users u
    WHERE u.id IN (SELECT o.user_id FROM orders o WHERE o.total > 5)
  `);

  expect(conditions).toEqual({ users: ['id'], orders: ['total'] });
});

test('the columns of every arm of nested set operations are collected', async () => {
  const { used } = await columnsOf('(SELECT a.x FROM a) UNION (SELECT b.y FROM b) UNION (SELECT c.z FROM c)');

  expect(used).toEqual({ a: ['x'], b: ['y'], c: ['z'] });
});

test('the columns of LIMIT and OFFSET subqueries are collected', async () => {
  const { used } = await columnsOf('SELECT 1 LIMIT (SELECT t.a FROM t) OFFSET (SELECT t.b FROM t)');

  expect(used).toEqual({ t: ['a', 'b'] });
});

test('an alias whose expression names the alias is not expanded forever', async () => {
  await expect(columnsOf('SELECT x + 1 AS x FROM t WHERE x > 0', { t: ['x'] })).resolves.toBeDefined();
});
