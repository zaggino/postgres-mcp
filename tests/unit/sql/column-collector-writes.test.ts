import { beforeAll, expect, test } from 'vitest';

import { tablesRead } from '../../../src/sql/column-collector.ts';
import { AstNode, loadParser, parseSql } from '../../../src/sql/pg-ast.ts';
import type { Roles } from '../../support/columns.ts';
import { parametersOf, rolesOf } from '../../support/columns.ts';

beforeAll(async () => {
  await loadParser();
});

const id = { name: 'id', table: 'users' };
const age = { name: 'age', table: 'users' };

test.each<[string, string, unknown[]]>([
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
    'WHEN NOT MATCHED BY SOURCE reads only the target',
    'MERGE INTO users USING orders ON orders.id = users.id WHEN NOT MATCHED BY SOURCE AND id = $1 THEN DELETE',
    [{ param: '$1', use: 'equality', column: id }],
  ],
  [
    'WHEN NOT MATCHED reads only the source, which has no known table here',
    `MERGE INTO users USING (SELECT id, total AS age FROM orders) o ON o.id = users.id
     WHEN NOT MATCHED AND age = $1 THEN INSERT (id) VALUES (o.id)`,
    [{ param: '$1', use: 'equality', column: { name: 'total', table: 'orders' } }],
  ],
  [
    'the predicate of the index ON CONFLICT names',
    'INSERT INTO users (id) VALUES (1) ON CONFLICT (id) WHERE age > $1 DO NOTHING',
    [{ param: '$1', use: 'range', column: age }],
  ],
])('parameters of a write: %s', async (_behaviour, sql, expected) => {
  const catalog = { users: ['id', 'age', 'name', 'tags'], orders: ['id', 'total'] };

  await expect(parametersOf(sql, catalog)).resolves.toEqual(expected);
});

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
    'ON CONFLICT, whose columns no index candidate helps',
    'INSERT INTO users (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET age = users.age + 1 WHERE users.age > 1',
    {},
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

test('the tables read by a DELETE hold its target, past a CTE of that name', async () => {
  const { stmts } = await parseSql('WITH users AS (SELECT 1 FROM orders) DELETE FROM users');
  const stmt = AstNode.from(stmts[0]?.stmt);

  expect(stmt && tablesRead(stmt)).toEqual(new Set(['orders', 'users']));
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
