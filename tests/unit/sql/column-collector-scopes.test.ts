import { beforeAll, expect, test } from 'vitest';

import { loadParser } from '../../../src/sql/pg-ast.ts';
import type { Roles } from '../../support/columns.ts';
import { rolesOf } from '../../support/columns.ts';

beforeAll(async () => {
  await loadParser();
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
  [
    'a join alias hides the tables of the join, so their names reach the enclosing query',
    'SELECT 1 FROM orders AS s WHERE EXISTS (SELECT 1 FROM (a AS s JOIN b ON true) AS j WHERE s.total = 1)',
    { orders: { total: 'equality' } },
  ],
  [
    'the ON condition inside an aliased join names the tables of the join',
    'SELECT 1 FROM orders AS s WHERE EXISTS (SELECT 1 FROM (a AS s JOIN b ON s.x = 1) AS j)',
    { a: { x: 'equality' } },
  ],
  [
    'the ON condition of a join does not see the FROM items before the join',
    'SELECT 1 FROM orders AS s, (a AS s JOIN b ON s.x = 1) AS j',
    { a: { x: 'equality' } },
  ],
  [
    'an ON condition in a subquery reaches the outer table past an earlier join alias of that name',
    'SELECT 1 FROM orders AS s WHERE EXISTS (SELECT 1 FROM (orders JOIN b ON true) AS s, (a JOIN b AS t ON s.x = 1) AS j)',
    { orders: { x: 'equality' } },
  ],
  [
    'an ON condition reaches its own side past an earlier derived table of that name',
    'SELECT 1 FROM orders WHERE EXISTS (SELECT 1 FROM (SELECT id AS x FROM orders) AS s, (a AS s JOIN b ON s.x = 1) AS j)',
    { orders: { id: 'used' }, a: { x: 'equality' } },
  ],
  [
    'a join alias hides an alias nested in it',
    'SELECT 1 FROM orders AS x WHERE EXISTS (SELECT 1 FROM ((a JOIN b ON true) AS x JOIN c ON true) AS j WHERE x.total = 1)',
    { orders: { total: 'equality' } },
  ],
  [
    'an outer ON condition of an aliased join names the alias nested in it',
    'SELECT 1 FROM orders AS x WHERE EXISTS (SELECT 1 FROM ((a JOIN b ON true) AS x JOIN c ON x.x = 1) AS j)',
    { a: { x: 'equality' } },
  ],
  [
    'a table of a join that has only a USING alias keeps its name',
    'SELECT 1 FROM orders AS s WHERE EXISTS (SELECT 1 FROM a AS s JOIN b USING (id) AS u WHERE s.x = 1)',
    { a: { x: 'equality' } },
  ],
  [
    'an UPDATE reads an aliased join by its alias and its ON condition by the table aliases',
    'UPDATE orders SET total = 1 FROM (a AS s JOIN b ON s.id = b.id) AS j WHERE j.x = 1',
    { a: { id: 'equality', x: 'equality' }, b: { id: 'equality' } },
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

test('an unqualified column in an ON condition comes from the two sides of its join only', async () => {
  await expect(rolesOf('SELECT 1 FROM a, (b JOIN c ON k = 1) AS j', { a: ['k'], b: ['k'] })).resolves.toEqual({
    b: { k: 'equality' },
  });
});
