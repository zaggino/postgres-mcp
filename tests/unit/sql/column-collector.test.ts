import { beforeAll, expect, test } from 'vitest';

import { CatalogColumns } from '../../../src/sql/catalog-columns.ts';
import type { ColumnRole, ParameterUse } from '../../../src/sql/column-collector.ts';
import { collectColumns, compareRoles, TableAliasVisitor } from '../../../src/sql/column-collector.ts';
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

/** Columns by table, cumulative over the roles: each set holds the next one. */
interface Usage {
  used: Map<string, Set<string>>;
  conditions: Map<string, Set<string>>;
  filters: Map<string, Set<string>>;
  equalities: Map<string, Set<string>>;
}

/** The columns whose role is `weakest` or stronger, without the tables that have none. */
function atLeast(
  columns: ReadonlyMap<string, ReadonlyMap<string, ColumnRole>>,
  weakest: ColumnRole
): Map<string, Set<string>> {
  return new Map(
    [...columns].flatMap(([table, roles]) => {
      const names = [...roles].filter(([, role]) => compareRoles(role, weakest) <= 0).map(([column]) => column);
      return names.length > 0 ? [[table, new Set(names)] as const] : [];
    })
  );
}

/** The column usage of a statement, with unqualified columns placed through `catalog`. */
async function usageOf(
  sql: string,
  catalog: Record<string, string[]> = {},
  canonical: Record<string, string> = {}
): Promise<Usage> {
  const { stmts } = await parseSql(sql);
  const stmt = AstNode.from(stmts[0]?.stmt);
  if (!stmt) {
    throw new Error(`no statement in ${sql}`);
  }
  const { columns } = await collectColumns(
    stmt,
    new CatalogColumns(catalogExecutor(catalog, undefined, { canonical }))
  );
  return {
    used: atLeast(columns, 'used'),
    conditions: atLeast(columns, 'sort'),
    filters: atLeast(columns, 'filter'),
    equalities: atLeast(columns, 'equality'),
  };
}

/** The used and condition columns of a statement, sorted by column name. */
async function columnsOf(
  sql: string,
  catalog: Record<string, string[]> = {},
  canonical: Record<string, string> = {}
): Promise<Columns> {
  const usage = await usageOf(sql, catalog, canonical);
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

test('a complex query with an ORDER BY alias collects the underlying columns', async () => {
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
      WHERE u.status = 'active' AND EXTRACT(YEAR FROM u.created_at) > 2020
      GROUP BY u.name, u.email, join_year
      HAVING COUNT(o.id) > 10
      ORDER BY revenue DESC
    `)
  ).resolves.toEqual({
    used: { users: ['created_at', 'email', 'id', 'name', 'status'], orders: ['id', 'total', 'user_id'] },
    // o.total comes from ORDER BY revenue, which is SUM(o.total)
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

test('an ORDER BY on a column alias counts as a condition on the column it names, not as a filter', async () => {
  const { conditions, filters } = await usageOf(`
    SELECT u.name, COUNT(o.id) as order_count
    FROM users u
    LEFT JOIN orders o ON u.id = o.user_id
    WHERE u.status = 'active'
    GROUP BY u.name
    ORDER BY order_count DESC
  `);

  // o.id comes from ORDER BY order_count, which is COUNT(o.id)
  expect(toRecord(conditions)).toEqual({ users: ['id', 'status'], orders: ['id', 'user_id'] });
  expect(toRecord(filters)).toEqual({ users: ['id', 'status'], orders: ['user_id'] });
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

test('a DISTINCT ON name reads the output column of that name before the input column', async () => {
  const { used } = await columnsOf('SELECT DISTINCT ON (x) y AS x FROM t ORDER BY x', { t: ['x', 'y'] });

  expect(used).toEqual({ t: ['y'] });
});

test('a subquery alias does not replace the outer ORDER BY alias of the same name', async () => {
  const { conditions } = await columnsOf('SELECT a AS x FROM t WHERE k IN (SELECT b AS x FROM u) ORDER BY x', {
    t: ['a', 'k'],
    u: ['b'],
  });

  expect(conditions).toEqual({ t: ['a', 'k'] });
});

test('an alias named after a column does not hide the column in WHERE', async () => {
  const { filters, equalities } = await usageOf("SELECT lower(name) AS name FROM users WHERE name = 'x'", {
    users: ['name'],
  });

  expect(toRecord(filters)).toEqual({ users: ['name'] });
  expect(toRecord(equalities)).toEqual({ users: ['name'] });
});

test('an unqualified column of the enclosing query in a correlated subquery is credited to the outer table', async () => {
  const { conditions } = await columnsOf('SELECT o.a FROM orders o WHERE EXISTS (SELECT 1 FROM items WHERE oid = id)', {
    orders: ['a', 'id'],
    items: ['oid'],
  });

  expect(conditions).toEqual({ orders: ['id'], items: ['oid'] });
});

test('an unqualified column the subquery table has is not credited to the outer table too', async () => {
  const { conditions } = await columnsOf('SELECT o.a FROM orders o WHERE EXISTS (SELECT 1 FROM items WHERE oid = id)', {
    orders: ['a', 'id'],
    items: ['id', 'oid'],
  });

  expect(conditions).toEqual({ items: ['id', 'oid'] });
});

test('an output column of a derived table in a subquery is not credited to the outer table', async () => {
  const { conditions } = await columnsOf(
    'SELECT t.a FROM t WHERE EXISTS (SELECT 1 FROM (SELECT u.b AS id FROM u) d WHERE id = 5)',
    { t: ['a', 'id'], u: ['b'] }
  );

  expect(conditions).toEqual({});
});

test('the tables inside a FROM subquery are no candidates for the outer unqualified columns', async () => {
  const { conditions } = await columnsOf('SELECT x FROM (SELECT inner_t.y FROM inner_t) d JOIN t ON true WHERE k = 1', {
    inner_t: ['y', 'k'],
    t: ['x', 'k'],
  });

  expect(conditions).toEqual({ t: ['k'] });
});

test('a CTE defined inside a FROM subquery does not hide an outer table of the same name', async () => {
  const { used } = await columnsOf('SELECT c.v FROM (WITH c AS (SELECT 1 AS v) SELECT c.v FROM c) d, c');

  expect(used).toEqual({ c: ['v'] });
});

test('a qualifier in a FROM subquery not marked LATERAL skips the sibling FROM items', async () => {
  const { used } = await columnsOf('SELECT (SELECT 1 FROM (SELECT t.f FROM v) z, u t) FROM t');

  expect(used).toEqual({ t: ['f'] });
});

test('a qualifier in a LATERAL subquery reaches the sibling FROM items', async () => {
  const { used } = await columnsOf('SELECT 1 FROM u t2, LATERAL (SELECT t2.f) z');

  expect(used).toEqual({ u: ['f'] });
});

test('an unqualified column in a LATERAL subquery skips the FROM items after it', async () => {
  const { conditions } = await columnsOf(
    'SELECT 1 FROM outer_t o WHERE EXISTS (SELECT 1 FROM LATERAL (SELECT 1 WHERE x > 0) s, inner_t i)',
    { outer_t: ['x'], inner_t: ['x'] }
  );

  expect(conditions).toEqual({ outer_t: ['x'] });
});

test('a name a column alias gives a table is not credited to an outer table', async () => {
  const { conditions } = await columnsOf(
    'SELECT 1 FROM outer_t WHERE EXISTS (SELECT 1 FROM inner_t AS i(x) WHERE x = 1)',
    {
      outer_t: ['x'],
      inner_t: ['a'],
    }
  );

  expect(conditions).toEqual({});
});

test('an ORDER BY name of a set operation in a subquery is not credited to an outer table', async () => {
  const { conditions } = await columnsOf(
    'SELECT 1 FROM outer_t t WHERE EXISTS (SELECT u.a FROM u UNION SELECT v.a FROM v ORDER BY a)',
    { outer_t: ['a'], u: ['a'], v: ['a'] }
  );

  expect(conditions).toEqual({});
});

test('an ORDER BY position reads the select-list entry at that position', async () => {
  const { conditions } = await columnsOf('SELECT id, lower(email) FROM users ORDER BY 2', { users: ['id', 'email'] });

  expect(conditions).toEqual({ users: ['email'] });
});

test('an ORDER BY position after a star credits no column, since the star shifts the positions', async () => {
  const { conditions } = await columnsOf('SELECT *, lower(name) FROM users ORDER BY 2', { users: ['email', 'name'] });

  expect(conditions).toEqual({});
});

test('a CTE of a WITH on INSERT is no table for the SELECT inside it', async () => {
  const { conditions } = await columnsOf(
    'WITH c AS (SELECT 1 AS k) INSERT INTO t SELECT u.x FROM u JOIN c ON c.k = u.a',
    { u: ['a', 'x'], c: ['k'] }
  );

  expect(conditions).toEqual({ u: ['a'] });
});

test('the table list does not count a CTE of a data-modifying statement nested in a SELECT', async () => {
  const { stmts } = await parseSql(
    'WITH x AS (WITH c AS (SELECT 1 AS k) INSERT INTO t SELECT k FROM c RETURNING *) SELECT * FROM x'
  );
  const visitor = new TableAliasVisitor();
  visitor.visit(AstNode.from(stmts[0]?.stmt));

  expect([...visitor.tables]).toEqual([]);
});

test('an ORDER BY position after a composite expansion credits no column', async () => {
  const { conditions } = await columnsOf('SELECT (u).*, lower(name) FROM users u ORDER BY 2', {
    users: ['email', 'name'],
  });

  expect(conditions).toEqual({});
});

test('same-named tables in two schemas stay apart', async () => {
  await expect(
    columnsOf('SELECT a.x FROM s1.items a JOIN s2.items b ON a.id = b.id WHERE b.y = 1', {
      's1.items': ['x', 'id'],
      's2.items': ['id', 'y'],
    })
  ).resolves.toEqual({
    used: { 's1.items': ['id', 'x'], 's2.items': ['id', 'y'] },
    conditions: { 's1.items': ['id'], 's2.items': ['id', 'y'] },
  });
});

test('a three-part column reference is credited to its schema-qualified table', async () => {
  const { used } = await columnsOf('SELECT s2.items.y FROM s2.items WHERE s2.items.id = 1', {
    's2.items': ['id', 'y'],
  });

  expect(used).toEqual({ 's2.items': ['id', 'y'] });
});

test('a schema-qualified table that is on the search path is keyed by its bare canonical name', async () => {
  const { used } = await columnsOf(
    "SELECT o.id FROM public.orders o WHERE o.status = 'x'",
    { 'public.orders': ['id', 'status'] },
    { 'public.orders': 'orders' }
  );

  expect(used).toEqual({ orders: ['id', 'status'] });
});

test('a schema-qualified reference does not match a table hidden behind an alias', async () => {
  const { used } = await columnsOf('SELECT s2.items.y FROM s2.items i WHERE i.id = 1', { 's2.items': ['id', 'y'] });

  expect(used).toEqual({ 's2.items': ['id'] });
});

test('a one-part qualifier does not match the relname of an aliased table', async () => {
  const { used } = await columnsOf('SELECT 1 FROM a.t AS x JOIN b.t ON x.id = b.t.id WHERE t.c = 1', {
    'a.t': ['id', 'c'],
    'b.t': ['id', 'c'],
  });

  expect(used).toEqual({ 'a.t': ['id'], 'b.t': ['c', 'id'] });
});

test.each<[string, string, Record<string, string[]>]>([
  [
    'a FROM subquery is scanned and its alias is no table',
    'SELECT s.id FROM (SELECT id, total FROM orders WHERE total > 10) s WHERE s.id > 5',
    { orders: ['id', 'total'] },
  ],
  [
    'a CTE name is no table and its body is collected',
    'WITH recent AS (SELECT id, total FROM orders WHERE total > 10) SELECT r.id FROM recent r',
    { orders: ['id', 'total'] },
  ],
  [
    'a column after a scalar subquery in the select list is still collected',
    'SELECT (SELECT max(x) FROM t2), u.name FROM users u WHERE u.id = 1 ORDER BY u.created',
    { users: ['created', 'id', 'name'], t2: ['x'] },
  ],
  ['GROUP BY', 'SELECT count(*) FROM orders GROUP BY status', { orders: ['status'] }],
  ['DISTINCT ON', 'SELECT DISTINCT ON (region) 1 FROM orders', { orders: ['region'] }],
  [
    'a named window',
    'SELECT sum(x) OVER w FROM orders WINDOW w AS (PARTITION BY region ORDER BY created)',
    { orders: ['created', 'region', 'x'] },
  ],
  [
    'a table inside a non-recursive CTE body of the same name is the real table',
    'WITH orders AS (SELECT * FROM orders WHERE status = 1) SELECT * FROM orders',
    { orders: ['status'] },
  ],
  ['SELECT * reads no column', 'SELECT * FROM users', {}],
  [
    'columns inside bare SQL/JSON structs',
    "SELECT json_value(t.col, '$.a') FROM t WHERE t.id = 1",
    { t: ['col', 'id'] },
  ],
])('used columns: %s', async (_behaviour, sql, expected) => {
  await expect(columnsOf(sql)).resolves.toMatchObject({ used: expected });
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
  const { parameters } = await collectColumns(stmt, new CatalogColumns(catalogExecutor(catalog)));
  return parameters.map(({ location, ...use }) => ({
    param: /^\$\d+/u.exec(sql.slice(location))?.[0] ?? '',
    ...use,
  }));
}

const id = { name: 'id', table: 'users' };
const age = { name: 'age', table: 'users' };
const name = { name: 'name', table: 'users' };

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
    'a NOT IN item is an equality',
    'SELECT 1 FROM users WHERE id NOT IN ($1)',
    [{ param: '$1', use: 'equality', column: id }],
  ],
  [
    'the parameter of ANY is an array, with its cast',
    'SELECT 1 FROM users WHERE id = ANY($1::int[])',
    [{ param: '$1', use: 'array', column: id, cast: { type: 'int4[]', literal: false } }],
  ],
  [
    'the elements of an ARRAY under ANY are compared one by one',
    'SELECT 1 FROM users WHERE id = ANY(ARRAY[$1, $2]::int[])',
    [
      { param: '$1', use: 'equality', column: id },
      { param: '$2', use: 'equality', column: id },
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
    [{ param: '$1', use: 'equality', column: id, cast: { type: 'uuid', literal: false } }],
  ],
  [
    'a typed literal is marked, and a computed operand gives no column',
    'SELECT 1 FROM users WHERE age > now() - interval $1',
    [{ param: '$1', use: 'arithmetic', cast: { type: 'interval', literal: true } }],
  ],
  [
    'LIMIT and OFFSET',
    'SELECT 1 FROM users LIMIT $1::int8 OFFSET $2',
    [
      { param: '$1', use: 'limit', cast: { type: 'int8', literal: false } },
      { param: '$2', use: 'offset' },
    ],
  ],
  [
    'a select-list parameter reached again through ORDER BY is listed once',
    'SELECT age + $1 AS total FROM users ORDER BY total',
    [{ param: '$1', use: 'arithmetic', column: age }],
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
    'outside a SELECT a column has a name only',
    'DELETE FROM users WHERE id = $1',
    [{ param: '$1', use: 'equality', column: { name: 'id' } }],
  ],
  [
    'an UPDATE assignment is an equality with its column',
    'UPDATE users SET name = $1::text WHERE age < $2',
    [
      { param: '$1', use: 'equality', column: { name: 'name' }, cast: { type: 'text', literal: false } },
      { param: '$2', use: 'range', column: { name: 'age' } },
    ],
  ],
  [
    'a parameter nothing describes is still listed',
    'INSERT INTO users (id) VALUES ($1)',
    [{ param: '$1', use: 'other' }],
  ],
])('parameters: %s', async (_behaviour, sql, expected) => {
  await expect(parametersOf(sql, { users: ['id', 'age', 'name'], orders: ['total'] })).resolves.toEqual(expected);
});

test('a compared column adds nothing to the columns of the statement', async () => {
  const { used } = await columnsOf('SELECT 1 FROM users LIMIT (CASE WHEN age > $1 THEN 1 END)', { users: ['age'] });

  expect(used).toEqual({});
});
