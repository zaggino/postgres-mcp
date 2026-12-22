import { beforeAll, expect, test } from 'vitest';

import { CatalogColumns } from '../../../src/sql/catalog-columns.ts';
import { collectColumns } from '../../../src/sql/column-collector.ts';
import { AstNode, loadParser, parseSql } from '../../../src/sql/pg-ast.ts';
import { catalogExecutor, FIRST_OID, isCatalogQuery } from '../../support/catalog.ts';
import { fakeExecutor, sentQueries } from '../../support/fake-executor.ts';

beforeAll(async () => {
  await loadParser();
});

const JOIN = 'SELECT name FROM users JOIN orders ON users.id = orders.user_id WHERE total > 10';

/** The columns a SELECT uses, with unqualified ones resolved through `catalog`. */
async function resolveColumns(catalog: CatalogColumns, sql: string): Promise<Record<string, string[]>> {
  const { stmts } = await parseSql(sql);
  const stmt = AstNode.from(stmts[0]?.stmt);
  if (!stmt) {
    throw new Error(`no statement in ${sql}`);
  }
  const { columns } = await collectColumns(stmt, catalog);
  return Object.fromEntries([...columns].map(([table, roles]) => [table, [...roles.keys()].sort()]));
}

test('an unqualified column is credited only to the joined table that has it', async () => {
  const catalog = new CatalogColumns(catalogExecutor({ users: ['id', 'name'], orders: ['id', 'user_id', 'total'] }));

  await expect(resolveColumns(catalog, JOIN)).resolves.toEqual({
    users: ['id', 'name'],
    orders: ['total', 'user_id'],
  });
});

test('an unqualified column both joined tables have is credited to both', async () => {
  const catalog = new CatalogColumns(catalogExecutor({ users: ['id', 'name'], orders: ['id', 'user_id', 'name'] }));

  await expect(resolveColumns(catalog, 'SELECT 1 FROM users, orders WHERE name = 1')).resolves.toEqual({
    users: ['name'],
    orders: ['name'],
  });
});

test('when the catalog query fails a single-table scope still credits its column and a join drops it', async () => {
  const catalog = new CatalogColumns(
    fakeExecutor((query) => {
      if (isCatalogQuery(query)) {
        throw new Error('permission denied');
      }
      return [];
    })
  );

  await expect(resolveColumns(catalog, 'SELECT 1 FROM orders WHERE total > 10')).resolves.toEqual({
    orders: ['total'],
  });
  await expect(resolveColumns(catalog, JOIN)).resolves.toEqual({
    users: ['id'],
    orders: ['user_id'],
  });
});

test('the columns of a table are read once', async () => {
  const executor = catalogExecutor({ orders: ['id', 'total'] });
  const catalog = new CatalogColumns(executor);

  await resolveColumns(catalog, 'SELECT 1 FROM orders WHERE total > 10');
  await resolveColumns(catalog, 'SELECT 1 FROM orders WHERE id > 10');

  expect(sentQueries(executor.executeResultSet).filter(isCatalogQuery)).toHaveLength(1);
});

test('a single-table scope credits its column when the catalog does not show the table', async () => {
  const catalog = new CatalogColumns(catalogExecutor({ users: ['id'] }));

  await expect(resolveColumns(catalog, 'SELECT 1 FROM other_schema_orders WHERE total > 10')).resolves.toEqual({
    other_schema_orders: ['total'],
  });
});

test('after a failed catalog read the catalog is not queried again', async () => {
  const executor = fakeExecutor((query) => {
    if (isCatalogQuery(query)) {
      throw new Error('permission denied');
    }
    return [];
  });
  const catalog = new CatalogColumns(executor);

  await resolveColumns(catalog, 'SELECT 1 FROM orders WHERE total > 10');
  await resolveColumns(catalog, 'SELECT 1 FROM items WHERE qty > 10');

  expect(sentQueries(executor.executeResultSet).filter(isCatalogQuery)).toHaveLength(1);
});

test('a table the catalog cannot resolve keeps its written, quoted name', async () => {
  const catalog = new CatalogColumns(catalogExecutor({}));

  await expect(resolveColumns(catalog, 'SELECT 1 FROM "Mixed" WHERE total > 10')).resolves.toEqual({
    '"Mixed"': ['total'],
  });
});

test('a table is looked up by written name or canonical key, and read once', async () => {
  const executor = catalogExecutor({ 's2.items': ['id'] }, () => [], {
    canonical: { 's2.items': '"S2".items' },
    schemas: { 's2.items': 'S2' },
  });
  const catalog = new CatalogColumns(executor);

  const written = await catalog.table('s2.items');
  const canonical = await catalog.table('"S2".items');

  expect(written).toEqual({ key: '"S2".items', schema: 'S2', relname: 'items', oid: FIRST_OID });
  expect(canonical).toEqual(written);
  expect(sentQueries(executor.executeResultSet).filter(isCatalogQuery)).toHaveLength(1);
});

test('a table the catalog does not have or cannot read gives no identity', async () => {
  await expect(new CatalogColumns(catalogExecutor({})).table('missing')).resolves.toBeUndefined();

  const failing = fakeExecutor(() => {
    throw new Error('permission denied');
  });
  await expect(new CatalogColumns(failing).table('orders')).resolves.toBeUndefined();
});
