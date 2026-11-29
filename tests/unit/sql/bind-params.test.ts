import { expect, test } from 'vitest';

import { SqlBindParams } from '../../../src/sql/bind-params.ts';
import { TableAliasVisitor } from '../../../src/sql/column-collector.ts';
import { AstNode, parseSql } from '../../../src/sql/pg-ast.ts';
import type { SqlExecutor } from '../../../src/sql/safe-sql.ts';
import type { Row } from '../../../src/sql/sql-driver.ts';
import { fakeExecutor } from '../../support/fake-executor.ts';

const noDatabase: SqlExecutor = fakeExecutor(() => []);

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
  const columns = await new SqlBindParams(noDatabase).extractColumns(sql);
  return {
    tables: [...aliasVisitor.tables].sort(),
    aliases: Object.fromEntries(aliasVisitor.aliases),
    columns: Object.fromEntries([...columns].map(([table, cols]) => [table, [...cols].sort()])),
  };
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

test('a subquery in FROM is scanned and its alias is treated as a table name', async () => {
  await expect(
    analyse('SELECT s.id FROM (SELECT id, total FROM orders WHERE total > 10) s WHERE s.id > 5')
  ).resolves.toEqual({
    tables: ['orders'],
    aliases: {},
    columns: { s: ['id'], orders: ['id', 'total'] },
  });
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

function statsDriver(row: Row): SqlExecutor {
  return fakeExecutor(() => [row]);
}

test('columns inside bare SQL/JSON structs are collected', async () => {
  await expect(analyse("SELECT json_value(t.col, '$.a') FROM t WHERE t.id = 1")).resolves.toEqual({
    tables: ['t'],
    aliases: {},
    columns: { t: ['col', 'id'] },
  });
});

const INT8 = { data_type: 'bigint', type_schema: 'pg_catalog', type_name: 'int8' };
const FLOAT8 = { data_type: 'double precision', type_schema: 'pg_catalog', type_name: 'float8' };
const TEXT = { data_type: 'text', type_schema: 'pg_catalog', type_name: 'text' };

test('a pg_stats integer beyond 2^53 is bound with every digit and cast to its type', async () => {
  const bind = new SqlBindParams(
    statsDriver({ ...INT8, common_vals: '{9007199254740993}', common_freqs: [0.5], histogram_bounds: null })
  );
  await expect(bind.replaceParameters('SELECT id FROM t WHERE t.id BETWEEN $1 AND $2')).resolves.toBe(
    `SELECT id FROM t WHERE t.id between '8556839292003944'::"pg_catalog"."int8" and '9457559217478042'::"pg_catalog"."int8"`
  );
});

test('a small pg_stats float is bound as a literal cast to its type', async () => {
  const bind = new SqlBindParams(
    statsDriver({ ...FLOAT8, common_vals: '{2e-05}', common_freqs: [0.5], histogram_bounds: null })
  );
  await expect(bind.replaceParameters('SELECT id FROM t WHERE t.price = $1')).resolves.toBe(
    `SELECT id FROM t WHERE t.price = '2e-05'::"pg_catalog"."float8"`
  );
});

test('a NULL most common value is never written; the most frequent non-null value is used', async () => {
  const bind = new SqlBindParams(
    statsDriver({ ...INT8, common_vals: '{NULL,1000}', common_freqs: [0.6, 0.4], histogram_bounds: null })
  );
  const result = await bind.replaceParameters('SELECT id FROM t WHERE t.n BETWEEN $1 AND $2');

  expect(result).toBe(`SELECT id FROM t WHERE t.n between '950'::"pg_catalog"."int8" and '1050'::"pg_catalog"."int8"`);
});

test('a quoted array element containing a comma is one literal', async () => {
  const bind = new SqlBindParams(
    statsDriver({ ...TEXT, common_vals: '{"a,b",c}', common_freqs: [0.5, 0.3], histogram_bounds: null })
  );
  await expect(bind.replaceParameters('SELECT id FROM t WHERE t.name = $1')).resolves.toBe(
    `SELECT id FROM t WHERE t.name = 'a,b'::"pg_catalog"."text"`
  );
});

test('mismatched common value frequencies still bound from the first common value, not the type default', async () => {
  const bind = new SqlBindParams(
    statsDriver({ ...INT8, common_vals: '{1000,2000}', common_freqs: [0.5], histogram_bounds: null })
  );
  const result = await bind.replaceParameters('SELECT id FROM t WHERE t.n BETWEEN $1 AND $2');

  expect(result).toBe(`SELECT id FROM t WHERE t.n between '950'::"pg_catalog"."int8" and '1050'::"pg_catalog"."int8"`);
});

test('a quote in a pg_stats text value cannot end the bound string literal', async () => {
  const bind = new SqlBindParams(
    statsDriver({ ...TEXT, common_vals: "{x'; DROP TABLE t; --}", common_freqs: [0.5], histogram_bounds: null })
  );

  const result = await bind.replaceParameters('SELECT id FROM t WHERE t.name = $1');

  expect(result).toContain(`'x''; DROP TABLE t; --'::"pg_catalog"."text"`);
  expect((await parseSql(result)).stmts).toHaveLength(1);
});

test('a BETWEEN on $1 and $2 does not rewrite the prefix of $10', async () => {
  const bind = new SqlBindParams(noDatabase);

  const result = await bind.replaceParameters('SELECT * FROM t WHERE a BETWEEN $1 AND $2 AND b = $10');

  expect(result).toBe('SELECT * FROM t WHERE a between 10 and 100 AND b = 44');
});

test('a column name with regex metacharacters is identified', () => {
  const bind = new SqlBindParams(noDatabase);

  expect(bind.identifyParameterColumn('where "a+b" = $1', new Map([['t', ['a+b']]]))).toEqual(['t', 'a+b']);
});

test('a column is not matched inside a longer column name', () => {
  const bind = new SqlBindParams(noDatabase);

  expect(bind.identifyParameterColumn('where user_id = $1', new Map([['t', ['id']]]))).toBeUndefined();
});

test('a non-ASCII column in a BETWEEN is resolved to its statistics', async () => {
  const bind = new SqlBindParams(
    statsDriver({
      ...INT8,
      common_vals: '{1000}',
      common_freqs: [0.5],
      histogram_bounds: null,
    })
  );

  const result = await bind.replaceParameters('SELECT * FROM t WHERE größe BETWEEN $1 AND $2');

  expect(result).toBe(`SELECT * FROM t WHERE größe between '950'::"pg_catalog"."int8" and '1050'::"pg_catalog"."int8"`);
});

test('a BETWEEN column written in upper case is resolved to its statistics', async () => {
  const bind = new SqlBindParams(
    statsDriver({
      ...INT8,
      common_vals: '{1000}',
      common_freqs: [0.5],
      histogram_bounds: null,
    })
  );

  const result = await bind.replaceParameters('SELECT * FROM t WHERE AGE BETWEEN $1 AND $2');

  expect(result).toBe(`SELECT * FROM t WHERE AGE between '950'::"pg_catalog"."int8" and '1050'::"pg_catalog"."int8"`);
});
