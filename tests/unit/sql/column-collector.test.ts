import { beforeAll, expect, test } from 'vitest';

import { CatalogColumns } from '../../../src/sql/catalog-columns.ts';
import type { ColumnRole } from '../../../src/sql/column-collector.ts';
import { collectColumns, collectParameters, tablesRead } from '../../../src/sql/column-collector.ts';
import type { ParameterUse } from '../../../src/sql/parameter-uses.ts';
import { AstNode, loadParser, parseSql } from '../../../src/sql/pg-ast.ts';
import { catalogExecutor } from '../../support/catalog.ts';

beforeAll(async () => {
  await loadParser();
});

type Roles = Record<string, Record<string, ColumnRole>>;

/** The column roles of a statement, with unqualified columns placed through `catalog`. */
async function rolesOf(
  sql: string,
  catalog: Record<string, string[]> = {},
  canonical: Record<string, string> = {}
): Promise<Roles> {
  const { stmts } = await parseSql(sql);
  const stmt = AstNode.from(stmts[0]?.stmt);
  if (!stmt) {
    throw new Error(`no statement in ${sql}`);
  }
  const columns = await collectColumns(stmt, new CatalogColumns(catalogExecutor(catalog, undefined, { canonical })));
  return Object.fromEntries([...columns].map(([table, roles]) => [table, Object.fromEntries(roles)]));
}

test('only the columns WHERE reads are equalities or filters', async () => {
  await expect(
    rolesOf("SELECT hobby FROM users WHERE name = 'Alice' AND age > 25", { users: ['hobby', 'name', 'age'] })
  ).resolves.toEqual({
    users: { name: 'equality', age: 'filter', hobby: 'used' },
  });
});

test('a qualified column its table does not have gets no role', async () => {
  await expect(rolesOf('SELECT 1 FROM users u WHERE u.ctid = $1 AND u.id = $2', { users: ['id'] })).resolves.toEqual({
    users: { id: 'equality' },
  });
});

test('the columns ON and WHERE compare with = are equalities', async () => {
  await expect(
    rolesOf(`
      SELECT u.name, o.order_date
      FROM users u
      JOIN orders o ON u.id = o.user_id
      WHERE o.status = 'pending' AND u.active = true
    `)
  ).resolves.toEqual({
    users: { active: 'equality', id: 'equality', name: 'used' },
    orders: { order_date: 'used', status: 'equality', user_id: 'equality' },
  });
});

test('a correlated reference in a condition is credited to the enclosing query table', async () => {
  await expect(
    rolesOf('SELECT o.a FROM orders o WHERE EXISTS (SELECT 1 FROM items i WHERE i.oid = o.id)')
  ).resolves.toEqual({
    orders: { a: 'used', id: 'equality' },
    items: { oid: 'equality' },
  });
});

test('a correlated reference two levels down is credited to the outermost table', async () => {
  await expect(
    rolesOf(`
    SELECT a.x FROM a
    WHERE EXISTS (
      SELECT 1 FROM b
      WHERE b.a_id = a.id AND EXISTS (SELECT 1 FROM c WHERE c.b_id = b.id AND c.k = a.k)
    )
  `)
  ).resolves.toEqual({
    a: { x: 'used', id: 'equality', k: 'equality' },
    b: { a_id: 'equality', id: 'equality' },
    c: { b_id: 'equality', k: 'equality' },
  });
});

test('a complex query with an ORDER BY alias collects the underlying columns', async () => {
  await expect(
    rolesOf(`
      SELECT
          u.name,
          u.email,
          EXTRACT(YEAR FROM u.created_at) as join_year,
          COUNT(o.id) as order_count,
          SUM(o.total) as revenue
      FROM users u
      LEFT JOIN orders o ON u.id = o.user_id
      WHERE u.status = 'active' AND EXTRACT(YEAR FROM u.created_at) > 2020
      GROUP BY u.name, u.email, join_year
      HAVING COUNT(o.id) > 10
      ORDER BY revenue DESC
    `)
  ).resolves.toEqual({
    users: { name: 'used', email: 'used', created_at: 'filter', status: 'equality', id: 'equality' },
    // o.total comes from ORDER BY revenue, which is SUM(o.total)
    orders: { id: 'filter', total: 'sort', user_id: 'equality' },
  });
});

test('condition columns of a comma join are attributed to their tables', async () => {
  await expect(
    rolesOf(`
    SELECT u.name, o.order_date
    FROM users u, orders o
    WHERE o.status = 'pending' AND u.active = true
  `)
  ).resolves.toEqual({
    users: { name: 'used', active: 'equality' },
    orders: { order_date: 'used', status: 'equality' },
  });
});

test('an ORDER BY column has the sort role', async () => {
  await expect(
    rolesOf(`
    SELECT u.name, o.order_date, o.amount
    FROM orders o
    JOIN users u ON o.user_id = u.id
    WHERE o.status = 'completed'
    ORDER BY o.order_date DESC
  `)
  ).resolves.toEqual({
    users: { name: 'used', id: 'equality' },
    orders: { order_date: 'sort', amount: 'used', status: 'equality', user_id: 'equality' },
  });
});

test('only columns a filter compares with =, IN or = ANY count as equalities', async () => {
  await expect(
    rolesOf(`
    SELECT o.total
    FROM orders o
    JOIN users u ON u.id = o.user_id
    WHERE o.status IN ('a', 'b') AND o.region = ANY ('{x}') AND o.shop IN (SELECT s.id FROM shops s)
      AND o.total > 10 AND lower(o.code) = 'x' AND o.kind <> 'x' AND o.tag NOT IN ('x')
    ORDER BY o.created = o.updated
  `)
  ).resolves.toEqual({
    users: { id: 'equality' },
    orders: {
      user_id: 'equality',
      status: 'equality',
      region: 'equality',
      shop: 'equality',
      total: 'filter',
      code: 'filter',
      kind: 'filter',
      tag: 'filter',
      created: 'sort',
      updated: 'sort',
    },
    shops: { id: 'used' },
  });
});

test('an ORDER BY on a column alias gives the column it names the sort role', async () => {
  await expect(
    rolesOf(`
    SELECT u.name, COUNT(o.id) as order_count
    FROM users u
    LEFT JOIN orders o ON u.id = o.user_id
    WHERE u.status = 'active'
    GROUP BY u.name
    ORDER BY order_count DESC
  `)
  ).resolves.toEqual({
    users: { name: 'used', status: 'equality', id: 'equality' },
    // o.id comes from ORDER BY order_count, which is COUNT(o.id)
    orders: { id: 'sort', user_id: 'equality' },
  });
});

test('the columns the ON clauses of a three-way join compare are equalities', async () => {
  await expect(
    rolesOf(`
    SELECT a.x FROM a
    JOIN b ON a.id = b.a_id
    JOIN c ON b.id = c.b_id
  `)
  ).resolves.toEqual({
    a: { x: 'used', id: 'equality' },
    b: { a_id: 'equality', id: 'equality' },
    c: { b_id: 'equality' },
  });
});

test('a subquery select list is no condition of the outer table', async () => {
  await expect(
    rolesOf(`
    SELECT u.name FROM users u
    WHERE u.id IN (SELECT o.user_id FROM orders o WHERE o.total > 5)
  `)
  ).resolves.toEqual({
    users: { name: 'used', id: 'equality' },
    orders: { user_id: 'used', total: 'filter' },
  });
});

test('the columns of every arm of nested set operations are collected', async () => {
  await expect(rolesOf('(SELECT a.x FROM a) UNION (SELECT b.y FROM b) UNION (SELECT c.z FROM c)')).resolves.toEqual({
    a: { x: 'used' },
    b: { y: 'used' },
    c: { z: 'used' },
  });
});

test('the columns of LIMIT and OFFSET subqueries are collected', async () => {
  await expect(rolesOf('SELECT 1 LIMIT (SELECT t.a FROM t) OFFSET (SELECT t.b FROM t)')).resolves.toEqual({
    t: { a: 'used', b: 'used' },
  });
});

test('a DISTINCT ON name reads the output column of that name before the input column', async () => {
  await expect(rolesOf('SELECT DISTINCT ON (x) y AS x FROM t ORDER BY x', { t: ['x', 'y'] })).resolves.toEqual({
    t: { y: 'sort' },
  });
});

test('a subquery alias does not replace the outer ORDER BY alias of the same name', async () => {
  await expect(
    rolesOf('SELECT a AS x FROM t WHERE k IN (SELECT b AS x FROM u) ORDER BY x', {
      t: ['a', 'k'],
      u: ['b'],
    })
  ).resolves.toEqual({
    t: { a: 'sort', k: 'equality' },
    u: { b: 'used' },
  });
});

test('an alias named after a column does not hide the column in WHERE', async () => {
  await expect(
    rolesOf("SELECT lower(name) AS name FROM users WHERE name = 'x'", {
      users: ['name'],
    })
  ).resolves.toEqual({ users: { name: 'equality' } });
});

test('an unqualified column of the enclosing query in a correlated subquery is credited to the outer table', async () => {
  await expect(
    rolesOf('SELECT o.a FROM orders o WHERE EXISTS (SELECT 1 FROM items WHERE oid = id)', {
      orders: ['a', 'id'],
      items: ['oid'],
    })
  ).resolves.toEqual({
    orders: { a: 'used', id: 'equality' },
    items: { oid: 'equality' },
  });
});

test('an unqualified column the subquery table has is not credited to the outer table too', async () => {
  await expect(
    rolesOf('SELECT o.a FROM orders o WHERE EXISTS (SELECT 1 FROM items WHERE oid = id)', {
      orders: ['a', 'id'],
      items: ['id', 'oid'],
    })
  ).resolves.toEqual({
    orders: { a: 'used' },
    items: { id: 'equality', oid: 'equality' },
  });
});

test('an output column of a derived table in a subquery is not credited to the outer table', async () => {
  await expect(
    rolesOf('SELECT t.a FROM t WHERE EXISTS (SELECT 1 FROM (SELECT u.b AS id FROM u) d WHERE id = 5)', {
      t: ['a', 'id'],
      u: ['b'],
    })
  ).resolves.toEqual({
    t: { a: 'used' },
    u: { b: 'used' },
  });
});

test('the tables inside a FROM subquery are no candidates for the outer unqualified columns', async () => {
  await expect(
    rolesOf('SELECT x FROM (SELECT inner_t.y FROM inner_t) d JOIN t ON true WHERE k = 1', {
      inner_t: ['y', 'k'],
      t: ['x', 'k'],
    })
  ).resolves.toEqual({
    t: { x: 'used', k: 'equality' },
    inner_t: { y: 'used' },
  });
});

test('a CTE defined inside a FROM subquery does not hide an outer table of the same name', async () => {
  await expect(rolesOf('SELECT c.v FROM (WITH c AS (SELECT 1 AS v) SELECT c.v FROM c) d, c')).resolves.toEqual({
    c: { v: 'used' },
  });
});

test('a qualifier in a FROM subquery not marked LATERAL skips the sibling FROM items', async () => {
  await expect(rolesOf('SELECT (SELECT 1 FROM (SELECT t.f FROM v) z, u t) FROM t')).resolves.toEqual({
    t: { f: 'used' },
  });
});

test('a qualifier in a LATERAL subquery reaches the sibling FROM items', async () => {
  await expect(rolesOf('SELECT 1 FROM u t2, LATERAL (SELECT t2.f) z')).resolves.toEqual({ u: { f: 'used' } });
});

test('an unqualified column in a LATERAL subquery skips the FROM items after it', async () => {
  await expect(
    rolesOf('SELECT 1 FROM outer_t o WHERE EXISTS (SELECT 1 FROM LATERAL (SELECT 1 WHERE x > 0) s, inner_t i)', {
      outer_t: ['x'],
      inner_t: ['x'],
    })
  ).resolves.toEqual({ outer_t: { x: 'filter' } });
});

test('a name a column alias gives a table is not credited to an outer table', async () => {
  await expect(
    rolesOf('SELECT 1 FROM outer_t WHERE EXISTS (SELECT 1 FROM inner_t AS i(x) WHERE x = 1)', {
      outer_t: ['x'],
      inner_t: ['a'],
    })
  ).resolves.toEqual({});
});

test('an ORDER BY name of a set operation in a subquery is not credited to an outer table', async () => {
  await expect(
    rolesOf('SELECT 1 FROM outer_t t WHERE EXISTS (SELECT u.a FROM u UNION SELECT v.a FROM v ORDER BY a)', {
      outer_t: ['a'],
      u: ['a'],
      v: ['a'],
    })
  ).resolves.toEqual({
    u: { a: 'used' },
    v: { a: 'used' },
  });
});

test('an ORDER BY position reads the select-list entry at that position', async () => {
  await expect(rolesOf('SELECT id, lower(email) FROM users ORDER BY 2', { users: ['id', 'email'] })).resolves.toEqual({
    users: { id: 'used', email: 'sort' },
  });
});

test('an ORDER BY position after a star credits no column, since the star shifts the positions', async () => {
  await expect(rolesOf('SELECT *, lower(name) FROM users ORDER BY 2', { users: ['email', 'name'] })).resolves.toEqual({
    users: { name: 'used' },
  });
});

test('a CTE of a WITH on INSERT is no table for the SELECT inside it', async () => {
  await expect(
    rolesOf('WITH c AS (SELECT 1 AS k) INSERT INTO t SELECT u.x FROM u JOIN c ON c.k = u.a', {
      u: ['a', 'x'],
      c: ['k'],
    })
  ).resolves.toEqual({ u: { x: 'used', a: 'equality' } });
});

test('an ORDER BY position after a composite expansion credits no column', async () => {
  await expect(
    rolesOf('SELECT (u).*, lower(name) FROM users u ORDER BY 2', {
      users: ['email', 'name'],
    })
  ).resolves.toEqual({ users: { name: 'used' } });
});

test('same-named tables in two schemas stay apart', async () => {
  await expect(
    rolesOf('SELECT a.x FROM s1.items a JOIN s2.items b ON a.id = b.id WHERE b.y = 1', {
      's1.items': ['x', 'id'],
      's2.items': ['id', 'y'],
    })
  ).resolves.toEqual({
    's1.items': { x: 'used', id: 'equality' },
    's2.items': { id: 'equality', y: 'equality' },
  });
});

test('a three-part column reference is credited to its schema-qualified table', async () => {
  await expect(
    rolesOf('SELECT s2.items.y FROM s2.items WHERE s2.items.id = 1', {
      's2.items': ['id', 'y'],
    })
  ).resolves.toEqual({ 's2.items': { y: 'used', id: 'equality' } });
});

test('a schema-qualified table that is on the search path is keyed by its bare canonical name', async () => {
  await expect(
    rolesOf(
      "SELECT o.id FROM public.orders o WHERE o.status = 'x'",
      { 'public.orders': ['id', 'status'] },
      { 'public.orders': 'orders' }
    )
  ).resolves.toEqual({ orders: { id: 'used', status: 'equality' } });
});

test('a schema-qualified reference does not match a table hidden behind an alias', async () => {
  await expect(
    rolesOf('SELECT s2.items.y FROM s2.items i WHERE i.id = 1', { 's2.items': ['id', 'y'] })
  ).resolves.toEqual({ 's2.items': { id: 'equality' } });
});

test('a one-part qualifier does not match the relname of an aliased table', async () => {
  await expect(
    rolesOf('SELECT 1 FROM a.t AS x JOIN b.t ON x.id = b.t.id WHERE t.c = 1', {
      'a.t': ['id', 'c'],
      'b.t': ['id', 'c'],
    })
  ).resolves.toEqual({
    'a.t': { id: 'equality' },
    'b.t': { c: 'equality', id: 'equality' },
  });
});

test.each<[string, string, Roles]>([
  [
    'a join alias hides an outer table alias of the same name',
    'SELECT 1 FROM orders AS j WHERE EXISTS (SELECT 1 FROM (a JOIN b ON true) AS j WHERE j.x = 1)',
    { a: { x: 'equality' } },
  ],
  [
    'the tables before and after the join do not get a column of the join alias',
    'SELECT 1 FROM orders, (a JOIN b ON true) AS j, public.items WHERE j.x = 1',
    { a: { x: 'equality' } },
  ],
  [
    'a column that no table of the join has is not credited to an outer table',
    'SELECT 1 FROM orders AS j WHERE EXISTS (SELECT 1 FROM (a JOIN b ON true) AS j WHERE j.total = 1)',
    {},
  ],
  [
    'a name that the column aliases of a join introduce is credited to no table',
    'SELECT 1 FROM (a JOIN b ON true) AS j(p, q, y) WHERE j.y = 1',
    {},
  ],
  [
    'a column that the column aliases of a join leave alone is credited to its table',
    'SELECT 1 FROM (a JOIN b ON true) AS j(p) WHERE j.x = 1',
    { a: { x: 'equality' } },
  ],
  [
    'a schema-qualified column is credited to a table written without its schema',
    'SELECT 1 FROM a WHERE public.a.x = 1',
    { a: { x: 'equality' } },
  ],
  [
    'a table written with the schema gets the column before an inner one written without it',
    'SELECT 1 FROM public.orders WHERE EXISTS (SELECT 1 FROM orders WHERE public.orders.total = 1)',
    { 'public.orders': { total: 'equality' } },
  ],
  [
    'the alias of a USING clause hides an outer table alias of the same name',
    'SELECT 1 FROM orders AS u WHERE EXISTS (SELECT 1 FROM a JOIN b USING (id) AS u WHERE u.id = 1)',
    { a: { id: 'equality' }, b: { id: 'equality' } },
  ],
])('a qualified column: %s', async (_behaviour, sql, expected) => {
  const catalog = {
    a: ['id', 'x'],
    b: ['id', 'y'],
    orders: ['id', 'x', 'total'],
    'public.orders': ['total'],
    'public.items': ['x'],
  };

  await expect(rolesOf(sql, catalog)).resolves.toEqual(expected);
});

test.each<[string, string, Roles]>([
  [
    'a FROM subquery is scanned and its alias is no table',
    'SELECT s.id FROM (SELECT id, total FROM orders WHERE total > 10) s WHERE s.id > 5',
    { orders: { id: 'used', total: 'filter' } },
  ],
  [
    'a CTE name is no table and its body is collected',
    'WITH recent AS (SELECT id, total FROM orders WHERE total > 10) SELECT r.id FROM recent r',
    { orders: { id: 'used', total: 'filter' } },
  ],
  [
    'a column after a scalar subquery in the select list is still collected',
    'SELECT (SELECT max(x) FROM t2), u.name FROM users u WHERE u.id = 1 ORDER BY u.created',
    { users: { created: 'sort', id: 'equality', name: 'used' }, t2: { x: 'used' } },
  ],
  ['GROUP BY', 'SELECT count(*) FROM orders GROUP BY status', { orders: { status: 'used' } }],
  ['DISTINCT ON', 'SELECT DISTINCT ON (region) 1 FROM orders', { orders: { region: 'used' } }],
  [
    'a named window',
    'SELECT sum(x) OVER w FROM orders WINDOW w AS (PARTITION BY region ORDER BY created)',
    { orders: { created: 'used', region: 'used', x: 'used' } },
  ],
  [
    'a table inside a non-recursive CTE body of the same name is the real table',
    'WITH orders AS (SELECT * FROM orders WHERE status = 1) SELECT * FROM orders',
    { orders: { status: 'equality' } },
  ],
  ['SELECT * reads no column', 'SELECT * FROM users', {}],
  [
    'columns inside bare SQL/JSON structs',
    "SELECT json_value(t.col, '$.a') FROM t WHERE t.id = 1",
    { t: { col: 'used', id: 'equality' } },
  ],
])('used columns: %s', async (_behaviour, sql, expected) => {
  await expect(rolesOf(sql)).resolves.toEqual(expected);
});

/** The parameters of a statement, each with its `$n` as written in place of the location. */
async function parametersOf(
  sql: string,
  catalog: Record<string, string[]> = {}
): Promise<(Omit<ParameterUse, 'location'> & { param: string })[]> {
  const { stmts } = await parseSql(sql);
  const stmt = AstNode.from(stmts[0]?.stmt);
  if (!stmt) {
    throw new Error(`no statement in ${sql}`);
  }
  const parameters = await collectParameters(stmt, new CatalogColumns(catalogExecutor(catalog)));
  return parameters.map(({ location, ...use }) => ({
    param: /^\$\d+/u.exec(sql.slice(location))?.[0] ?? '',
    ...use,
  }));
}

const id = { name: 'id', table: 'users' };
const age = { name: 'age', table: 'users' };
const name = { name: 'name', table: 'users' };
const total = { name: 'total', table: 'orders' };

test.each<[string, string, unknown[]]>([
  [
    'IN items are equalities',
    'SELECT 1 FROM users WHERE id IN ($1, $2)',
    [
      { param: '$1', use: 'equality', column: id },
      { param: '$2', use: 'equality', column: id },
    ],
  ],
  [
    'the parameter of ANY is an array, with its cast',
    'SELECT 1 FROM users WHERE id = ANY($1::int[])',
    [{ param: '$1', use: 'array', column: id, cast: { type: 'int4', isArray: true } }],
  ],
  [
    'the elements of an ARRAY under ANY are compared one by one',
    'SELECT 1 FROM users WHERE id = ANY(ARRAY[$1, $2::int8]::int[])',
    [
      { param: '$1', use: 'equality', column: id, cast: { type: 'int4', isArray: false } },
      { param: '$2', use: 'equality', column: id, cast: { type: 'int8', isArray: false } },
    ],
  ],
  [
    'BETWEEN gives a lower and an upper bound',
    'SELECT 1 FROM users WHERE age BETWEEN $1 AND $2',
    [
      { param: '$1', use: 'lower', column: age },
      { param: '$2', use: 'upper', column: age },
    ],
  ],
  [
    'a parameter on the left is compared with the column on the right',
    'SELECT 1 FROM users WHERE $1 < age',
    [{ param: '$1', use: 'range', column: age }],
  ],
  [
    'rows pair their items by position',
    'SELECT 1 FROM users WHERE (id, age) IN (($1, $2))',
    [
      { param: '$1', use: 'equality', column: id },
      { param: '$2', use: 'equality', column: age },
    ],
  ],
  [
    'patterns are found inside the escape functions of the grammar',
    'SELECT 1 FROM users WHERE name NOT ILIKE $1 OR name SIMILAR TO $2',
    [
      { param: '$1', use: 'pattern', column: name },
      { param: '$2', use: 'pattern', column: name },
    ],
  ],
  [
    'a cast keeps the comparison',
    'SELECT 1 FROM users WHERE id = $1::uuid',
    [{ param: '$1', use: 'equality', column: id, cast: { type: 'uuid', isArray: false } }],
  ],
  [
    'a typed literal is marked, and a computed operand gives no column',
    'SELECT 1 FROM users WHERE age > now() - interval $1',
    [{ param: '$1', use: 'duration', cast: { type: 'interval', isArray: false }, typedLiteral: true }],
  ],
  [
    'a select-list parameter reached again through ORDER BY is listed once',
    'SELECT age + $1 AS total FROM users ORDER BY total',
    [{ param: '$1', use: 'shift', column: age }],
  ],
  [
    'a correlated subquery places each column at its own level',
    'SELECT 1 FROM users u WHERE EXISTS (SELECT 1 FROM orders o WHERE o.total > $1 AND u.age = $2)',
    [
      { param: '$1', use: 'range', column: { name: 'total', table: 'orders' } },
      { param: '$2', use: 'equality', column: age },
    ],
  ],
  [
    'the WHERE of a DELETE places the parameter in its table',
    'DELETE FROM users WHERE id = $1',
    [{ param: '$1', use: 'equality', column: id }],
  ],
  [
    'an UPDATE assignment is an equality with its column',
    'UPDATE users SET name = $1::text WHERE age < $2',
    [
      {
        param: '$1',
        use: 'equality',
        column: { name: 'name' },
        cast: { type: 'text', isArray: false },
      },
      { param: '$2', use: 'range', column: age },
    ],
  ],
  [
    'a parameter nothing describes is still listed',
    'INSERT INTO users (id) VALUES ($1)',
    [{ param: '$1', use: 'other' }],
  ],
  ['<> ALL takes an array', 'SELECT 1 FROM users WHERE id <> ALL($1)', [{ param: '$1', use: 'array', column: id }]],
  [
    'IS DISTINCT FROM is an equality',
    'SELECT 1 FROM users WHERE age IS DISTINCT FROM $1',
    [{ param: '$1', use: 'equality', column: age }],
  ],
  [
    'IS NOT DISTINCT FROM is an equality',
    'SELECT 1 FROM users WHERE age IS NOT DISTINCT FROM $1',
    [{ param: '$1', use: 'equality', column: age }],
  ],
  [
    'NOT BETWEEN gives a lower and an upper bound',
    'SELECT 1 FROM users WHERE age NOT BETWEEN $1 AND $2',
    [
      { param: '$1', use: 'lower', column: age },
      { param: '$2', use: 'upper', column: age },
    ],
  ],
  [
    'a value between two columns is a range of the first',
    'SELECT 1 FROM users WHERE $1 BETWEEN age AND id',
    [{ param: '$1', use: 'range', column: age }],
  ],
  [
    'row BETWEEN pairs the bounds by position',
    'SELECT 1 FROM users WHERE (id, age) BETWEEN ($1, $2) AND ($3, $4)',
    [
      { param: '$1', use: 'lower', column: id },
      { param: '$2', use: 'lower', column: age },
      { param: '$3', use: 'upper', column: id },
      { param: '$4', use: 'upper', column: age },
    ],
  ],
  [
    'a CASE result beside a typed sibling takes its type',
    'SELECT CASE WHEN age > 1 THEN $1 ELSE age END FROM users',
    [{ param: '$1', use: 'untyped' }],
  ],
  [
    'COALESCE arguments take the type of a sibling, if one has a type',
    'SELECT COALESCE($1, age), COALESCE($2, $3) FROM users',
    [
      { param: '$1', use: 'untyped' },
      { param: '$2', use: 'other' },
      { param: '$3', use: 'other' },
    ],
  ],
  [
    'a simple CASE compares its operand with each WHEN',
    'SELECT 1 FROM users WHERE CASE age WHEN $1 THEN true END',
    [{ param: '$1', use: 'equality', column: age }],
  ],
  [
    'a parameter compared with a subquery gets the column of the subquery',
    'SELECT 1 FROM users WHERE $1 IN (SELECT id FROM orders) AND $2 < ANY (SELECT total FROM orders)',
    [
      { param: '$1', use: 'equality', column: { name: 'id', table: 'orders' } },
      { param: '$2', use: 'range', column: total },
    ],
  ],
  [
    'a row compared with a subquery pairs the targets by position',
    'SELECT 1 FROM users WHERE (age, $1) IN (SELECT id, total FROM orders)',
    [{ param: '$1', use: 'equality', column: total }],
  ],
  [
    'a renamed output column of a FROM subquery is the column behind it',
    'SELECT 1 FROM (SELECT age, name AS id FROM users) s WHERE s.age > $1 AND s.id = $2',
    [
      { param: '$1', use: 'range', column: age },
      { param: '$2', use: 'equality', column: name },
    ],
  ],
  [
    'an output column of a CTE is placed in the table the CTE reads, not another with the name',
    'WITH c AS (SELECT u.id FROM users u) SELECT 1 FROM c JOIN orders o ON o.total = c.id WHERE c.id = $1',
    [{ param: '$1', use: 'equality', column: id }],
  ],
  [
    'a star in a CTE stands for its FROM',
    'WITH c AS (SELECT * FROM users) SELECT 1 FROM c WHERE c.age = $1',
    [{ param: '$1', use: 'equality', column: age }],
  ],
  [
    'CTE column aliases rename by position',
    'WITH c (k, n) AS (SELECT id, age FROM users) SELECT 1 FROM c WHERE c.n = $1',
    [{ param: '$1', use: 'equality', column: age }],
  ],
  [
    'an unqualified column of a FROM subquery is followed into it',
    'SELECT 1 FROM (SELECT total AS amount FROM orders) s WHERE amount > $1',
    [{ param: '$1', use: 'range', column: total }],
  ],
  [
    'a recursive CTE that reads itself leaves the column unplaced',
    'WITH RECURSIVE a AS (SELECT x FROM a) SELECT 1 FROM a WHERE x = $1',
    [{ param: '$1', use: 'equality', column: { name: 'x' } }],
  ],
  [
    'the operands of % are compared with no value of the column',
    'SELECT 1 FROM users WHERE age % $1 = 0',
    [{ param: '$1', use: 'other', column: age }],
  ],
  [
    'the elements of an ARRAY beside a containment operator are elements of the other side',
    'SELECT 1 FROM users WHERE ARRAY[$1]::text[] <@ tags',
    [
      {
        param: '$1',
        use: 'element',
        column: { name: 'tags', table: 'users' },
        cast: { type: 'text', isArray: false },
      },
    ],
  ],
  [
    'a branch with a cast types its siblings',
    'SELECT COALESCE($1, $2::int)',
    [
      { param: '$1', use: 'untyped' },
      { param: '$2', use: 'untyped', cast: { type: 'int4', isArray: false } },
    ],
  ],
  [
    'a comparison with a cast operand gives its type',
    'SELECT 1 FROM users WHERE age::date = $1',
    [{ param: '$1', use: 'equality', cast: { type: 'date', isArray: false } }],
  ],
  ['<= is a range', 'SELECT 1 FROM users WHERE age <= $1', [{ param: '$1', use: 'range', column: age }]],
  [
    'array overlap is an equality',
    'SELECT 1 FROM users WHERE tags && $1',
    [{ param: '$1', use: 'equality', column: { name: 'tags', table: 'users' } }],
  ],
  [
    'a column subtracted from a parameter makes it a value of that column',
    'SELECT 1 FROM users WHERE $1 - age > 0',
    [{ param: '$1', use: 'equality', column: age }],
  ],
  [
    'what is added to or subtracted from the current timestamp is a duration, unlike a shift of the date',
    'SELECT 1 WHERE now() - $1 > $2 + LOCALTIMESTAMP AND CURRENT_DATE - $3 > CURRENT_DATE AND $4 - now() > $5::interval AND $6 + now() > now()',
    [
      { param: '$1', use: 'duration' },
      { param: '$2', use: 'duration' },
      { param: '$3', use: 'shift' },
      { param: '$4', use: 'instant' },
      { param: '$5', use: 'range', cast: { type: 'interval', isArray: false } },
      { param: '$6', use: 'duration' },
    ],
  ],
  [
    'the offsets of a RANGE frame are distances in the ORDER BY column',
    'SELECT count(*) OVER w FROM users WINDOW w AS (ORDER BY age RANGE $1 PRECEDING)',
    [{ param: '$1', use: 'distance', column: age }],
  ],
  [
    'the elements of an ARRAY compared with = or <> are elements of the other side',
    'SELECT 1 FROM users WHERE tags = ARRAY[$1] OR ARRAY[$2] <> tags OR $3 = ARRAY[1]',
    [
      { param: '$1', use: 'element', column: { name: 'tags', table: 'users' } },
      { param: '$2', use: 'element', column: { name: 'tags', table: 'users' } },
      { param: '$3', use: 'array' },
    ],
  ],
  [
    'GREATEST and LEAST arguments are value branches',
    'SELECT GREATEST($1, age), LEAST($2, $3) FROM users',
    [
      { param: '$1', use: 'untyped' },
      { param: '$2', use: 'number' },
      { param: '$3', use: 'number' },
    ],
  ],
  [
    'every row of IN (VALUES) is compared with the tested columns by position',
    'SELECT 1 FROM users WHERE id IN (VALUES ($1)) OR (id, age) IN (VALUES ($2, $3), ($4, $5))',
    [
      { param: '$1', use: 'equality', column: id },
      { param: '$2', use: 'equality', column: id },
      { param: '$3', use: 'equality', column: age },
      { param: '$4', use: 'equality', column: id },
      { param: '$5', use: 'equality', column: age },
    ],
  ],
  [
    'the leftmost arm of a set operation names its output',
    'WITH c AS (SELECT id FROM users UNION SELECT total FROM orders) SELECT 1 FROM c WHERE c.id = $1',
    [{ param: '$1', use: 'equality', column: id }],
  ],
  [
    'NULLIF compares for equality',
    'SELECT NULLIF(age, $1) FROM users',
    [{ param: '$1', use: 'equality', column: age }],
  ],
  [
    'a target of a later UNION arm under IN is compared with the tested column',
    'SELECT 1 FROM users WHERE age IN (SELECT id FROM orders UNION SELECT $1)',
    [{ param: '$1', use: 'equality', column: age }],
  ],
  [
    'a value compared with max of a column is a value of that column',
    'SELECT 1 FROM users GROUP BY name HAVING max(age) > $1',
    [{ param: '$1', use: 'range', column: age }],
  ],
  [
    'an ON CONFLICT DO UPDATE assignment is an equality with its column',
    'INSERT INTO users (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET name = $1',
    [{ param: '$1', use: 'equality', column: { name: 'name' } }],
  ],
  [
    'ON CONFLICT DO UPDATE ... WHERE reads excluded as a row of the target',
    'INSERT INTO users (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET name = excluded.name WHERE excluded.age > $1',
    [{ param: '$1', use: 'range', column: age }],
  ],
  [
    'a CTE with the name of the target does not replace it',
    'WITH users AS (SELECT total AS id FROM orders) DELETE FROM users WHERE id = $1',
    [{ param: '$1', use: 'equality', column: id }],
  ],
  [
    'SET of an array element has a name only',
    'UPDATE users SET tags[1] = $1',
    [{ param: '$1', use: 'equality', column: { name: 'tags' } }],
  ],
  [
    'SET of several columns at once places no parameter',
    'UPDATE users SET (age, name) = ($1, $2)',
    [
      { param: '$1', use: 'other' },
      { param: '$2', use: 'other' },
    ],
  ],
  [
    'column aliases rename the outputs of a FROM subquery',
    'SELECT 1 FROM (SELECT age FROM users) s(k) WHERE s.k = $1',
    [{ param: '$1', use: 'equality', column: age }],
  ],
  [
    'column aliases on a CTE reference rename its outputs',
    'WITH c AS (SELECT age FROM users) SELECT 1 FROM c AS x(k) WHERE x.k = $1',
    [{ param: '$1', use: 'equality', column: age }],
  ],
  [
    'the arguments of GREATEST compared with a column are values of that column',
    'SELECT 1 FROM users WHERE name = GREATEST($1, $2)',
    [
      { param: '$1', use: 'equality', column: name },
      { param: '$2', use: 'equality', column: name },
    ],
  ],
  [
    'the results of a CASE compared with a column are values of that column',
    'SELECT 1 FROM users WHERE name = CASE WHEN id = $1 THEN $2 ELSE $3 END',
    [
      { param: '$1', use: 'equality', column: id },
      { param: '$2', use: 'equality', column: name },
      { param: '$3', use: 'equality', column: name },
    ],
  ],
  [
    'a value compared with COALESCE is a value of its column',
    'SELECT 1 FROM users WHERE COALESCE(age, now()) > $1',
    [{ param: '$1', use: 'range', column: age }],
  ],
  [
    'a value compared with a column plus an interval is a value of that column',
    "SELECT 1 FROM users WHERE age + interval '1 day' > $1",
    [{ param: '$1', use: 'range', column: age }],
  ],
  [
    'a value compared with ALL of a subquery gets the column of the subquery',
    'SELECT 1 FROM users WHERE $1 > ALL (SELECT total FROM orders)',
    [{ param: '$1', use: 'range', column: total }],
  ],
  [
    'a function, CURRENT_DATE and now() give the parameter their type',
    'SELECT 1 WHERE date(created) = $1 AND current_date >= $2 AND now() BETWEEN $3 AND $4',
    [
      { param: '$1', use: 'equality', cast: { type: 'date', isArray: false } },
      { param: '$2', use: 'range', cast: { type: 'date', isArray: false } },
      { param: '$3', use: 'lower', cast: { type: 'timestamptz', isArray: false } },
      { param: '$4', use: 'upper', cast: { type: 'timestamptz', isArray: false } },
    ],
  ],
  [
    'the right operand of a jsonb path operator is a path',
    'SELECT 1 FROM users WHERE name #>> $1 = $2',
    [
      { param: '$1', use: 'path', column: name },
      { param: '$2', use: 'equality' },
    ],
  ],
  [
    'a count behind a subquery is no column, whatever its alias',
    'SELECT 1 FROM (SELECT count(*) AS created FROM users GROUP BY id) s WHERE created > $1',
    [{ param: '$1', use: 'range' }],
  ],
  [
    'a column of a qualified star is placed on the table that has it',
    'SELECT 1 FROM (SELECT u.*, o.* FROM users u JOIN orders o ON true) s WHERE total = $1',
    [{ param: '$1', use: 'equality', column: total }],
  ],
  [
    'the field of date_trunc and date_part is a unit, and a truncated column behind a CTE is still the column',
    'WITH c AS (SELECT date_trunc($1, age) AS bucket, date_part($2, age) FROM users) SELECT 1 FROM c WHERE bucket = $3',
    [
      { param: '$1', use: 'unit' },
      { param: '$2', use: 'unit' },
      { param: '$3', use: 'equality', column: age },
    ],
  ],
  [
    'a column qualified with a join alias is followed into a derived table of the join',
    'SELECT 1 FROM (users JOIN (SELECT total AS t FROM orders) AS d ON true) AS j WHERE j.t = $1',
    [{ param: '$1', use: 'equality', column: total }],
  ],
  [
    'COLLATE on either side keeps the comparison',
    'SELECT 1 FROM users WHERE name = $1 COLLATE "C" AND name COLLATE "C" = $2 AND name LIKE $3 COLLATE "C"',
    [
      { param: '$1', use: 'equality', column: name },
      { param: '$2', use: 'equality', column: name },
      { param: '$3', use: 'pattern', column: name },
    ],
  ],
  [
    'the zone of AT TIME ZONE is a zone',
    'SELECT 1 FROM users WHERE age AT TIME ZONE $1 > $2',
    [
      { param: '$1', use: 'zone' },
      { param: '$2', use: 'range', column: age },
    ],
  ],
  [
    'the right side of <@ is a container, unlike that of @>',
    'SELECT 1 FROM users WHERE tags @> $1 AND tags <@ $2',
    [
      { param: '$1', use: 'equality', column: { name: 'tags', table: 'users' } },
      { param: '$2', use: 'container', column: { name: 'tags', table: 'users' } },
    ],
  ],
])('parameters: %s', async (_behaviour, sql, expected) => {
  const catalog = { users: ['id', 'age', 'name', 'tags'], orders: ['id', 'total'] };

  await expect(parametersOf(sql, catalog)).resolves.toEqual(expected);
});

test('an aliased CTE does not hide the enclosing table that has its name', async () => {
  const sql =
    'WITH orders AS (SELECT id FROM audit) SELECT 1 FROM public.orders WHERE EXISTS ' +
    '(SELECT 1 FROM orders x WHERE x.id = orders.user_id AND orders.total = $1)';
  const catalog = { audit: ['id'], 'public.orders': ['user_id', 'total'] };

  await expect(rolesOf(sql, catalog)).resolves.toEqual({
    audit: { id: 'used' },
    'public.orders': { user_id: 'equality', total: 'equality' },
  });
  await expect(parametersOf(sql, catalog)).resolves.toEqual([
    { param: '$1', use: 'equality', column: { name: 'total', table: 'public.orders' } },
  ]);
});

test('a column behind a long chain of CTEs that each read the previous one twice is placed', async () => {
  const depth = 40;
  const chain = Array.from({ length: depth }, (_, i) => `c${i + 1} AS (SELECT * FROM c${i} a, c${i} b)`);
  const sql = `WITH c0 AS (SELECT id FROM users), ${chain.join(', ')} SELECT 1 FROM c${depth} WHERE id = $1`;

  await expect(parametersOf(sql, { users: ['id'] })).resolves.toEqual([{ param: '$1', use: 'equality', column: id }]);
});

test('subqueries that each order by the alias of the inner one are walked once', async () => {
  let sql = 'SELECT $1 AS x ORDER BY x';
  for (let depth = 0; depth < 40; depth += 1) {
    sql = `SELECT (${sql}) AS x ORDER BY x`;
  }

  await expect(parametersOf(sql, {})).resolves.toEqual([{ param: '$1', use: 'other' }]);
});

const WIDE = `ARRAY[${'a, '.repeat(3000)}a]`;

test.each<[string, string, ColumnRole]>([
  ['ORDER BY position', `SELECT ${WIDE} FROM t ORDER BY 1${', 1'.repeat(3000)}`, 'sort'],
  ['ORDER BY name', `SELECT ${WIDE} AS k FROM t ORDER BY k${', k'.repeat(3000)}`, 'sort'],
  ['DISTINCT ON position', `SELECT DISTINCT ON (1${', 1'.repeat(3000)}) ${WIDE} FROM t`, 'used'],
])(
  'thousands of items that name one wide expression by %s are read without blocking the server',
  async (_by, sql, role) => {
    await expect(rolesOf(sql, { t: ['a'] })).resolves.toEqual({ t: { a: role } });
  }
);

test.each<[string, string, Roles]>([
  [
    'UPDATE ... FROM with a join',
    `UPDATE users u SET name = o.note FROM orders o JOIN items i ON i.order_id = o.id
     WHERE u.id = o.user_id AND age > 1 RETURNING u.email`,
    {
      users: { id: 'equality', age: 'filter', email: 'used' },
      orders: { note: 'used', id: 'equality', user_id: 'equality' },
      items: { order_id: 'equality' },
    },
  ],
  [
    'DELETE ... USING',
    'DELETE FROM users u USING orders o WHERE o.user_id = u.id AND total > 5',
    { users: { id: 'equality' }, orders: { user_id: 'equality', total: 'filter' } },
  ],
  [
    'MERGE',
    `MERGE INTO users u USING orders o ON u.id = o.user_id
     WHEN MATCHED AND o.total > 1 THEN UPDATE SET age = u.age + 1
     WHEN NOT MATCHED THEN INSERT (id) VALUES (o.note)`,
    { users: { id: 'equality', age: 'used' }, orders: { user_id: 'equality', total: 'used', note: 'used' } },
  ],
  [
    'a join alias of the FROM items does not cover the target',
    'DELETE FROM users USING (orders JOIN items ON true) AS j WHERE j.id = 1',
    { orders: { id: 'equality' } },
  ],
  [
    'the SELECT of an INSERT does not see the target',
    'INSERT INTO users (id) SELECT id FROM orders WHERE age > 1',
    { orders: { id: 'used' } },
  ],
  [
    'a name the target and the source both have goes to the qualified table',
    "UPDATE users u SET name = 'x' FROM orders o WHERE o.id = 1",
    { orders: { id: 'equality' } },
  ],
  [
    'a correlated subquery in WHERE reaches the target',
    'DELETE FROM users WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = users.id AND o.total > age)',
    { users: { id: 'equality', age: 'filter' }, orders: { user_id: 'equality', total: 'filter' } },
  ],
  [
    'an UPDATE inside a CTE',
    "WITH c AS (UPDATE users SET name = 'x' WHERE age > 1 RETURNING id) SELECT 1 FROM c",
    { users: { age: 'filter', id: 'used' } },
  ],
])('writes: %s', async (_behaviour, sql, expected) => {
  const catalog = {
    users: ['id', 'age', 'name', 'email'],
    orders: ['id', 'user_id', 'total', 'note'],
    items: ['order_id'],
  };

  await expect(rolesOf(sql, catalog)).resolves.toEqual(expected);
});

test.each<[string, string, string[]]>([
  ['UPDATE', 'UPDATE users SET age = 1 FROM orders', ['orders', 'users']],
  ['DELETE, past a CTE of its name', 'WITH users AS (SELECT 1 FROM orders) DELETE FROM users', ['orders', 'users']],
  ['MERGE', 'MERGE INTO users USING orders ON true WHEN MATCHED THEN DELETE', ['orders', 'users']],
  ['INSERT, which reads no row of its target', 'INSERT INTO users SELECT * FROM orders', ['orders']],
])('the tables read by %s', async (_statement, sql, expected) => {
  const { stmts } = await parseSql(sql);
  const stmt = AstNode.from(stmts[0]?.stmt);

  expect(stmt && [...tablesRead(stmt)].toSorted((a, b) => a.localeCompare(b))).toEqual(expected);
});

test.each<[string, string]>([
  [
    'whose WHERE nests 500 levels of parentheses',
    `DELETE FROM users WHERE ${'(id = 1 AND (id = 1 OR '.repeat(250)}id = 1${'))'.repeat(250)}`,
  ],
  [
    'after 1,000 chained CTEs',
    `WITH c0 AS (SELECT 1), ${Array.from({ length: 1000 }, (_, i) => `c${i + 1} AS (SELECT * FROM c${i})`).join(', ')}
     DELETE FROM users WHERE id = 1`,
  ],
])('a DELETE %s is read without blocking the server', async (_shape, sql) => {
  await expect(rolesOf(sql, { users: ['id'] })).resolves.toEqual({ users: { id: 'equality' } });
});
