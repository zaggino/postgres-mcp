import { expect, test } from 'vitest';

import { SqlBindParams } from '../../../src/sql/bind-params.ts';
import { CatalogColumns } from '../../../src/sql/catalog-columns.ts';
import { parseSql, SqlParseError } from '../../../src/sql/pg-ast.ts';
import type { SqlExecutor } from '../../../src/sql/safe-sql.ts';
import type { Row } from '../../../src/sql/sql-driver.ts';
import { CallRefusedError, QueryCancelledError, QueryTimeoutError } from '../../../src/sql/sql-driver.ts';
import { catalogExecutor } from '../../support/catalog.ts';
import { fakeExecutor } from '../../support/fake-executor.ts';
import { databaseError } from '../../support/fake-pool.ts';

const noDatabase: SqlExecutor = fakeExecutor(() => []);

function bindParams(executor: SqlExecutor): SqlBindParams {
  return new SqlBindParams(executor, new CatalogColumns(executor));
}

/** Every column the stats tests bind, in the one table `t`; every other query answers with the stats `row`. */
const STATS_CATALOG = { t: ['id', 'price', 'n', 'name', 'age', 'span'] };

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

/** The columns of a profile row that describe the type. */
function typeRow(name: string, schema = 'pg_catalog', elementVisible = true): Row {
  const element = name.startsWith('_') ? name.slice(1) : null;
  return {
    type_schema: schema,
    type_name: name,
    is_string: name === 'text' || name === 'citext',
    first_label: name === 'mood' || name === '_mood' ? 'happy' : null,
    element_type: element,
    element_schema: element === null ? null : schema,
    element_visible: element !== null && elementVisible,
  };
}

const INT8 = typeRow('int8');
const FLOAT8 = typeRow('float8');
const TEXT = typeRow('text');
const TIMESTAMP = typeRow('timestamp');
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

  expect(result).toBe("SELECT * FROM t WHERE a BETWEEN '10' AND '100' AND b = '44'");
});

test('a numeric column is bound to its middle histogram bound in a range and its first common value in an equality', async () => {
  const bind = bindParams(
    statsDriver({
      ...typeRow('numeric'),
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
    `SELECT 1 FROM t WHERE created > '2023-01-15'::"pg_catalog"."timestamp"`
  );
  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE created < $1')).resolves.toBe(
    `SELECT 1 FROM t WHERE created < '2023-01-15'::"pg_catalog"."timestamp"`
  );
  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE created = $1')).resolves.toBe(
    `SELECT 1 FROM t WHERE created = '2023-01-01'::"pg_catalog"."timestamp"`
  );
});

test('a boolean column is bound to its first common value', async () => {
  const bind = bindParams(
    columnStatsDriver({ t: ['active'] }, { 't.active': { ...NO_VALUES, ...typeRow('bool'), common_vals: '{f,t}' } })
  );

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE active = $1')).resolves.toBe(
    `SELECT 1 FROM t WHERE active = 'f'::"pg_catalog"."bool"`
  );
});

test('a LIKE parameter is bound to a pattern, not to a common value', async () => {
  const bind = bindParams(
    statsDriver({ ...TEXT, common_vals: '{John,Alice}', common_freqs: [0.5, 0.3], histogram_bounds: null })
  );

  await expect(bind.replaceParameters('SELECT id FROM t WHERE name LIKE $1')).resolves.toBe(
    "SELECT id FROM t WHERE name LIKE '%sample%'"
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
    AND o.order_date > '2023-01-15'::"pg_catalog"."timestamp"`);
});

test('a statement outside a SELECT gets values guessed from the column names', async () => {
  const bind = bindParams(noDatabase);

  await expect(bind.replaceParameters('DELETE FROM users WHERE id = $1')).resolves.toBe(
    "DELETE FROM users WHERE id = '44'"
  );
  await expect(
    bind.replaceParameters(
      'DELETE FROM users WHERE status = $1 AND created_at > $2 AND name LIKE $3 AND age BETWEEN $4 AND $5'
    )
  ).resolves.toBe(
    "DELETE FROM users WHERE status = 'active' AND created_at > '2023-01-01' AND name LIKE '%sample%' AND age BETWEEN '10' AND '100'"
  );
});

test('a parameter beside its column inside COALESCE is bound from the statistics of that column', async () => {
  const bind = bindParams(statsDriver({ ...TEXT, common_vals: '{open}', common_freqs: [0.5], histogram_bounds: null }));

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE name = COALESCE($1, name)')).resolves.toBe(
    `SELECT 1 FROM t WHERE name = COALESCE('open'::"pg_catalog"."text", name)`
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
    "SELECT id FROM t WHERE lower(name) = '44'"
  );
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
      ...typeRow('int2'),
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
  const bind = bindParams(
    statsDriver({ ...TEXT, common_vals: '{a$$$&5b}', common_freqs: [0.5], histogram_bounds: null })
  );

  const result = await bind.replaceParameters('SELECT * FROM t WHERE t.name BETWEEN $1 AND $2 AND t.id = $3');

  expect(result.split(`'a$$$&5b'::"pg_catalog"."text"`)).toHaveLength(4);
  expect(result).not.toContain('sample_value');
});

test('an interval column gets an interval value, typed from its statistics when it has them', async () => {
  const bind = bindParams(
    statsDriver({
      ...typeRow('interval'),
      common_vals: '{"1 day","3 days"}',
      common_freqs: [0.6, 0.4],
      histogram_bounds: null,
    })
  );

  await expect(bind.replaceParameters('SELECT * FROM t WHERE t.span = $1')).resolves.toBe(
    `SELECT * FROM t WHERE t.span = '1 day'::"pg_catalog"."interval"`
  );
});

test('a BETWEEN column qualified by the relname of a schema-qualified table is bound from its statistics', async () => {
  const row = { ...typeRow('int8'), common_vals: '{1000}', common_freqs: [0.5] };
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

/** The statistics row of a column of a `pg_catalog` type, with no values unless given. */
function statsRow(type: string, values: Row = {}): Row {
  return { ...NO_VALUES, ...typeRow(type), ...values };
}

test('text that is no parameter stays as written', async () => {
  const bind = bindParams(noDatabase);

  await expect(
    bind.replaceParameters("SELECT 'costs $2', now() - interval '7 days' FROM t WHERE a = $1 -- not $3")
  ).resolves.toBe("SELECT 'costs $2', now() - interval '7 days' FROM t WHERE a = '44' -- not $3");
});

test('a parameter after non-ASCII text is replaced where it stands', async () => {
  const bind = bindParams(noDatabase);

  await expect(bind.replaceParameters("SELECT 'žluťoučký 🐎' FROM t WHERE a = $1 AND b = 1")).resolves.toBe(
    "SELECT 'žluťoučký 🐎' FROM t WHERE a = '44' AND b = 1"
  );
});

test('every occurrence of a repeated parameter and every statement is bound', async () => {
  const bind = bindParams(noDatabase);

  await expect(
    bind.replaceParameters('SELECT 1 FROM t WHERE a = $1 OR b = $1; SELECT 1 FROM t WHERE status = $2')
  ).resolves.toBe("SELECT 1 FROM t WHERE a = '44' OR b = '44'; SELECT 1 FROM t WHERE status = 'active'");
});

test('a parameter under a long chain of intervals is bound', async () => {
  const chain = (value: string) => `SELECT ${"interval '1 day' + (".repeat(60)}${value}${')'.repeat(60)}`;

  await expect(bindParams(noDatabase).replaceParameters(chain('$1'))).resolves.toBe(chain("'2023-01-01'::timestamp"));
});

test('a query that does not parse is returned unchanged', async () => {
  const bind = bindParams(noDatabase);

  await expect(bind.replaceParameters('SELEC * FROM t WHERE a = $1')).resolves.toBe('SELEC * FROM t WHERE a = $1');
});

test.each([
  [
    'IN items',
    'SELECT 1 FROM t WHERE n IN ($1, $2)',
    `SELECT 1 FROM t WHERE n IN ('7'::"pg_catalog"."int4", '7'::"pg_catalog"."int4")`,
  ],
  [
    'a parameter left of the column',
    'SELECT 1 FROM t WHERE $1 <> n',
    `SELECT 1 FROM t WHERE '7'::"pg_catalog"."int4" <> n`,
  ],
  ['a parameter with a cast of its own', 'SELECT 1 FROM t WHERE n = $1::int', `SELECT 1 FROM t WHERE n = '7'::int`],
  [
    'the array of ANY',
    'SELECT 1 FROM t WHERE n = ANY($1)',
    `SELECT 1 FROM t WHERE n = ANY(ARRAY['7'::"pg_catalog"."int4"]::"pg_catalog"."int4"[])`,
  ],
])('%s get the value of the compared column from its statistics', async (_behaviour, sql, expected) => {
  const bind = bindParams(
    columnStatsDriver({ t: ['n'] }, { 't.n': statsRow('int4', { common_vals: '{7}', common_freqs: [0.5] }) })
  );

  await expect(bind.replaceParameters(sql)).resolves.toBe(expected);
});

test('an inet column contained in or equal to a parameter is bound from its statistics', async () => {
  const bind = bindParams(
    columnStatsDriver({ t: ['ip'] }, { 't.ip': statsRow('inet', { common_vals: '{10.0.0.1}', common_freqs: [0.5] }) })
  );

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE ip <<= $1')).resolves.toBe(
    `SELECT 1 FROM t WHERE ip <<= '10.0.0.1'::"pg_catalog"."inet"`
  );
});

test('a column of another type is bound from its histogram', async () => {
  const bind = bindParams(
    columnStatsDriver(
      { t: ['u'] },
      { 't.u': statsRow('uuid', { histogram_bounds: '{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11}' }) }
    )
  );

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE u = $1')).resolves.toBe(
    `SELECT 1 FROM t WHERE u = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::"pg_catalog"."uuid"`
  );
});

test.each([
  ['text', 'c = $1', `c = 'sample_value'::"pg_catalog"."text"`],
  ['time', 'c = $1', `c = '12:00:00'::"pg_catalog"."time"`],
  ['uuid', 'c = $1', `c = '00000000-0000-0000-0000-000000000000'::"pg_catalog"."uuid"`],
  ['tsvector', 'c = $1', 'c = NULL::"pg_catalog"."tsvector"'],
  ['date', 'c + $1 > now()', 'c + 44 > now()'],
  ['int4', 'c % $1 = 0', "c % '44' = 0"],
  ['date', 'c - $1 < $2', `c - 44 < '2023-01-15'::"pg_catalog"."date"`],
  ['_int4', 'c @> ARRAY[$1]', `c @> ARRAY['44'::"pg_catalog"."int4"]`],
  ['int4range', 'c @> $1::int', "c @> '44'::int"],
  ['timestamp', 'c <@ $1::tsrange', "c <@ 'empty'::tsrange"],
  ['time', "c + $1 > '01:00'", "c + '1 day'::interval > '01:00'"],
  ['interval', "c * $1 > '1 day'", "c * 44 > '1 day'"],
  ['text', 'c = $1::int::text', "c = '44'::int::text"],
  ['_text', 'c = $1', `c = '{}'::"pg_catalog"."_text"`],
  ['bool', 'c = $1', `c = 'true'::"pg_catalog"."bool"`],
  ['float8', 'c = $1', `c = '44.5'::"pg_catalog"."float8"`],
])('a %s column without statistics gets a valid value in %s', async (type, condition, bound) => {
  const bind = bindParams(columnStatsDriver({ t: ['c'] }, { 't.c': statsRow(type) }));

  await expect(bind.replaceParameters(`SELECT 1 FROM t WHERE ${condition}`)).resolves.toBe(
    `SELECT 1 FROM t WHERE ${bound}`
  );
});

test.each([
  ['a typed literal', 'SELECT now() - interval $1', "SELECT now() - interval '1 day'"],
  [
    'a cast beside a function call',
    'SELECT 1 FROM t WHERE lower(name) = $1::uuid',
    "SELECT 1 FROM t WHERE lower(name) = '00000000-0000-0000-0000-000000000000'::uuid",
  ],
  [
    'CASE branches that are all parameters',
    'SELECT sum(CASE WHEN true THEN $1 ELSE $2 END)',
    'SELECT sum(CASE WHEN true THEN 44 ELSE 44 END)',
  ],
  ['a condition of its own', 'SELECT 1 WHERE $1', 'SELECT 1 WHERE true'],
  ['a sort item', 'SELECT 1 ORDER BY $1', "SELECT 1 ORDER BY 'sample_value'::text"],
  ['a pattern and its escape', "SELECT 'a' LIKE $1 ESCAPE $2", "SELECT 'a' LIKE '%sample%' ESCAPE '!'"],
  [
    'a value an interval is added to',
    "SELECT $1 + interval '1 day'",
    "SELECT '2023-01-01'::timestamp + interval '1 day'",
  ],
  [
    'an id whose name contains "date"',
    'DELETE FROM t WHERE candidateid = $1',
    "DELETE FROM t WHERE candidateid = '44'",
  ],
  [
    'a column whose name has "time" inside a word',
    'DELETE FROM t WHERE lifetime_score = $1',
    "DELETE FROM t WHERE lifetime_score = '44'",
  ],
  ['a jsonb path', 'SELECT 1 FROM t WHERE c #>> $1 = $2', "SELECT 1 FROM t WHERE c #>> '{}' = '44'"],
  [
    'a value compared with a shifted current time',
    "SELECT $1 > now() - interval '1 day'",
    "SELECT '2023-01-01' > now() - interval '1 day'",
  ],
  ['a value compared with an age', 'SELECT age(now(), now()) > $1', "SELECT age(now(), now()) > '1 day'"],
  [
    'a value a parameter times an interval is taken from',
    "SELECT $1 - $2 * interval '1 day'",
    "SELECT '2023-01-01'::timestamp - 44 * interval '1 day'",
  ],
  [
    'a value an interval times a number is taken from',
    "SELECT $1 - interval '1 day' * 2",
    "SELECT '2023-01-01'::timestamp - interval '1 day' * 2",
  ],
  [
    'a value an interval divided by a parameter is taken from',
    "SELECT $1 - interval '1 day' / $2",
    "SELECT '2023-01-01'::timestamp - interval '1 day' / 44",
  ],
  ['an inserted value', 'INSERT INTO t (a) VALUES ($1)', "INSERT INTO t (a) VALUES ('44')"],
  ['a date named in one word', 'DELETE FROM t WHERE orderdate = $1', "DELETE FROM t WHERE orderdate = '2023-01-01'"],
  [
    'a date named by its _on suffix',
    'DELETE FROM t WHERE shipped_on = $1',
    "DELETE FROM t WHERE shipped_on = '2023-01-01'",
  ],
  ['a span taken from the current time', 'SELECT now() - $1', "SELECT now() - '1 day'::interval"],
  [
    'a range that holds a cast value',
    'SELECT now()::date <@ $1',
    `SELECT now()::date <@ '(,)'::"pg_catalog"."daterange"`,
  ],
  ['a span taken from an interval', "SELECT interval '3 days' - $1", "SELECT interval '3 days' - '1 day'::interval"],
  [
    'a number beside a cast column in a BETWEEN',
    'SELECT 1 FROM t WHERE c::int BETWEEN $1 AND $2',
    "SELECT 1 FROM t WHERE c::int BETWEEN '10' AND '20'",
  ],
  [
    'a value bounded by two dates',
    "SELECT $1 BETWEEN '2020-01-01'::date AND '2020-02-01'::date",
    "SELECT '2023-01-01' BETWEEN '2020-01-01'::date AND '2020-02-01'::date",
  ],
  ['a range literal', 'SELECT tsrange $1', "SELECT tsrange 'empty'"],
  [
    'the offset of a RANGE frame over a cast to a date',
    'SELECT count(*) OVER (ORDER BY c::date RANGE $1 PRECEDING) FROM t',
    "SELECT count(*) OVER (ORDER BY c::date RANGE '1 day'::interval PRECEDING) FROM t",
  ],
  ['a cast', 'SELECT $1::date', "SELECT '2023-01-01'::date"],
  ['an array cast', 'SELECT $1::int[]', 'SELECT NULL::int[]'],
  [
    'the bounds of a derived date',
    'SELECT 1 FROM (SELECT now() AS due_date) s WHERE due_date BETWEEN $1 AND $2',
    "SELECT 1 FROM (SELECT now() AS due_date) s WHERE due_date BETWEEN '2023-01-01' AND '2023-01-31'",
  ],
  ['a parameter beside a column in COALESCE', 'SELECT COALESCE($1, c) FROM t', 'SELECT COALESCE(NULL, c) FROM t'],
  ['the field of date_trunc', 'SELECT date_trunc($1, now())', "SELECT date_trunc('day', now())"],
  ['a cast field of date_trunc', 'SELECT date_trunc($1::text, now())', "SELECT date_trunc('day'::text, now())"],
  ['a time zone', 'SELECT c AT TIME ZONE $1 FROM t', "SELECT c AT TIME ZONE 'UTC' FROM t"],
  ['LIMIT and OFFSET', 'SELECT 1 LIMIT $1 OFFSET $2', 'SELECT 1 LIMIT 100 OFFSET 0'],
  ['ANY without a column', 'SELECT 1 WHERE 1 = ANY($1)', "SELECT 1 WHERE 1 = ANY('{}')"],
  ['a condition beside AND', 'SELECT 1 FROM t WHERE $1 AND c > 1', 'SELECT 1 FROM t WHERE true AND c > 1'],
  ['a JOIN condition', 'SELECT 1 FROM t JOIN u ON $1', 'SELECT 1 FROM t JOIN u ON true'],
  [
    'the WHEN of a CASE without an operand and an aggregate FILTER',
    'SELECT CASE WHEN $1 THEN 1 END, count(*) FILTER (WHERE $2) FROM t',
    'SELECT CASE WHEN true THEN 1 END, count(*) FILTER (WHERE true) FROM t',
  ],
  [
    'DISTINCT ON and GROUP BY items',
    'SELECT DISTINCT ON ($1) 1 FROM t GROUP BY $2',
    "SELECT DISTINCT ON ('sample_value'::text) 1 FROM t GROUP BY 'sample_value'::text",
  ],
  [
    'the offsets of a ROWS frame',
    'SELECT count(*) OVER (ORDER BY c ROWS BETWEEN $1 PRECEDING AND $2 FOLLOWING) FROM t',
    'SELECT count(*) OVER (ORDER BY c ROWS BETWEEN 44 PRECEDING AND 44 FOLLOWING) FROM t',
  ],
  [
    'a CASE result beside NULL',
    'SELECT CASE WHEN true THEN $1 ELSE NULL END',
    'SELECT CASE WHEN true THEN 44 ELSE NULL END',
  ],
  [
    'a span taken from a truncated now()',
    "SELECT date_trunc('day', now()) - $1",
    "SELECT date_trunc('day', now()) - '1 day'::interval",
  ],
  [
    'a span taken from a shifted current date',
    "SELECT CURRENT_DATE + interval '1 day' - $1",
    "SELECT CURRENT_DATE + interval '1 day' - '1 day'::interval",
  ],
  ['the field of extract', 'SELECT extract($1 FROM c) FROM t', "SELECT extract('day' FROM c) FROM t"],
  ['the operand of IS TRUE', 'SELECT 1 WHERE $1 IS TRUE', 'SELECT 1 WHERE true IS TRUE'],
  ['a value compared with a function of another schema', 'SELECT myschema.now() > $1', "SELECT myschema.now() > '44'"],
  [
    'a value beside a cast that holds a parameter',
    'SELECT 1 FROM t WHERE date_trunc($1, created_at)::date = $2',
    "SELECT 1 FROM t WHERE date_trunc('day', created_at)::date = '2023-01-01'",
  ],
  [
    'a value beside a cast of a JSON key',
    'SELECT 1 FROM t WHERE (data->>$1)::uuid = $2',
    "SELECT 1 FROM t WHERE (data->>'44')::uuid = '00000000-0000-0000-0000-000000000000'",
  ],
  [
    'a time converted to a time zone',
    "SELECT 1 FROM t WHERE created_at >= $1 AT TIME ZONE 'UTC'",
    "SELECT 1 FROM t WHERE created_at >= '2023-01-01'::timestamp AT TIME ZONE 'UTC'",
  ],
  [
    'the subtrahend of a difference compared with an interval',
    "SELECT 1 WHERE now() - $1 < interval '1 day'",
    "SELECT 1 WHERE now() - '2023-01-01' < interval '1 day'",
  ],
  [
    'a value compared with a null test',
    'SELECT 1 FROM t WHERE (c IS NULL) = $1',
    "SELECT 1 FROM t WHERE (c IS NULL) = 'true'",
  ],
  [
    'a value compared with to_date',
    "SELECT $1 < to_date('2020', 'YYYY')",
    "SELECT '2023-01-01' < to_date('2020', 'YYYY')",
  ],
  [
    'a value compared with NULLIF of a cast',
    'SELECT 1 WHERE $1 = NULLIF(now()::date, NULL)',
    "SELECT 1 WHERE '2023-01-01' = NULLIF(now()::date, NULL)",
  ],
  ['the operand of AT LOCAL', 'SELECT $1 AT LOCAL', "SELECT '44' AT LOCAL"],
])('%s is bound by its place in the query', async (_behaviour, sql, expected) => {
  await expect(bindParams(noDatabase).replaceParameters(sql)).resolves.toBe(expected);
});

test('a typed literal of an enum is written as a plain string from the statistics of its column', async () => {
  const mood = { ...NO_VALUES, ...typeRow('mood', 'public'), common_vals: '{sad}', common_freqs: [0.5] };
  const bind = bindParams(columnStatsDriver({ t: ['feeling'] }, { 't.feeling': mood }));

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE feeling = mood $1')).resolves.toBe(
    "SELECT 1 FROM t WHERE feeling = mood 'sad'"
  );
});

test('a value of a type outside pg_catalog has no cast, which restricted mode would refuse', async () => {
  const mood = { ...NO_VALUES, ...typeRow('mood', 'public'), common_vals: '{sad}', common_freqs: [0.5] };
  const bind = bindParams(columnStatsDriver({ t: ['feeling'] }, { 't.feeling': mood }));

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE feeling = $1 OR feeling = ANY($2)')).resolves.toBe(
    `SELECT 1 FROM t WHERE feeling = 'sad' OR feeling = ANY('{"sad"}')`
  );
});

test('a parameter compared with the elements of an array column gets a value of the element type', async () => {
  const tags = { ...NO_VALUES, ...typeRow('_int4') };
  const bind = bindParams(columnStatsDriver({ t: ['tags'] }, { 't.tags': tags }));

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE $1 = ANY(tags)')).resolves.toBe(
    `SELECT 1 FROM t WHERE '44'::"pg_catalog"."int4" = ANY(tags)`
  );
});

test.each([
  ['on the search_path', true, `'happy'::"mood"`],
  ['off the search_path', false, "'happy'"],
])('an element of an array of a type outside pg_catalog %s is bound as %s', async (_where, visible, bound) => {
  const moods = { ...NO_VALUES, ...typeRow('_mood', 'public', visible) };
  const bind = bindParams(columnStatsDriver({ t: ['moods'] }, { 't.moods': moods }));

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE $1 = ANY(moods)')).resolves.toBe(
    `SELECT 1 FROM t WHERE ${bound} = ANY(moods)`
  );
});

test.each([
  ['feeling = $1', "feeling = 'happy'"],
  ['feeling = ANY($1)', `feeling = ANY('{"happy"}')`],
])('an enum column without statistics is bound to its first label in %s', async (condition, bound) => {
  const mood = { ...NO_VALUES, ...typeRow('mood', 'public') };
  const bind = bindParams(columnStatsDriver({ t: ['feeling'] }, { 't.feeling': mood }));

  await expect(bind.replaceParameters(`SELECT 1 FROM t WHERE ${condition}`)).resolves.toBe(
    `SELECT 1 FROM t WHERE ${bound}`
  );
});

test('a tsquery parameter is bound to a query that is not NULL', async () => {
  const bind = bindParams(columnStatsDriver({ t: ['tv'] }, { 't.tv': statsRow('tsvector') }));

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE tv @@ $1::tsquery')).resolves.toBe(
    "SELECT 1 FROM t WHERE tv @@ 'sample'::tsquery"
  );
});

test.each([
  ['text', 'pg_catalog', 'c = $1', `c = 'sample_value'::"pg_catalog"."text"`],
  ['text', 'pg_catalog', 'c BETWEEN $1 AND $2', `c BETWEEN 'm'::"pg_catalog"."text" AND 'n'::"pg_catalog"."text"`],
  ['citext', 'public', 'c = $1', "c = 'sample_value'"],
  ['bytea', 'pg_catalog', 'c > $1', `c > ''::"pg_catalog"."bytea"`],
])('a %s column (schema %s) with only a histogram gets no row value in %s', async (type, schema, condition, bound) => {
  const row = {
    ...NO_VALUES,
    ...typeRow(type, schema),
    histogram_bounds: '{a@example.com,b@example.com,c@example.com}',
  };
  const bind = bindParams(columnStatsDriver({ t: ['c'] }, { 't.c': row }));

  await expect(bind.replaceParameters(`SELECT 1 FROM t WHERE ${condition}`)).resolves.toBe(
    `SELECT 1 FROM t WHERE ${bound}`
  );
});

test('a typed literal compared with a date column is bound from its histogram', async () => {
  const row = statsRow('date', { histogram_bounds: '{2024-01-01,2024-02-01,2024-03-01}' });
  const bind = bindParams(columnStatsDriver({ t: ['c'] }, { 't.c': row }));

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE c BETWEEN date $1 AND date $2')).resolves.toBe(
    "SELECT 1 FROM t WHERE c BETWEEN date '2024-01-01' AND date '2024-03-01'"
  );
});

test('a type outside pg_catalog named date keeps its histogram bounds out of the query', async () => {
  const row = { ...NO_VALUES, ...typeRow('date', 'public'), histogram_bounds: '{alice,bob,carol}' };
  const bind = bindParams(columnStatsDriver({ t: ['c'] }, { 't.c': row }));

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE c = $1')).resolves.toBe('SELECT 1 FROM t WHERE c = NULL');
});

test('an enum column with only a histogram is bound to a label from it', async () => {
  const mood = { ...NO_VALUES, ...typeRow('mood', 'public'), histogram_bounds: '{calm,happy,sad}' };
  const bind = bindParams(columnStatsDriver({ t: ['feeling'] }, { 't.feeling': mood }));

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE feeling = $1')).resolves.toBe(
    "SELECT 1 FROM t WHERE feeling = 'calm'"
  );
});

test('the RANGE frame offset over a date column is bound to an interval', async () => {
  const bind = bindParams(columnStatsDriver({ t: ['d'] }, { 't.d': statsRow('date') }));
  const query = (offset: string) =>
    `SELECT count(*) OVER (ORDER BY d RANGE BETWEEN ${offset} PRECEDING AND CURRENT ROW) FROM t`;

  await expect(bind.replaceParameters(query('$1'))).resolves.toBe(query("'1 day'::interval"));
});

test('a common value out of range for the cast around the parameter is not written', async () => {
  const row = statsRow('int8', { common_vals: '{9007199254740993}', common_freqs: [0.5] });
  const bind = bindParams(columnStatsDriver({ t: ['c'] }, { 't.c': row }));

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE c = $1::int')).resolves.toBe(
    "SELECT 1 FROM t WHERE c = '44'::int"
  );
});

test.each([
  ['int4', '{7}', 'c = $1::numeric', "c = '7'::numeric"],
  ['float8', '{1e300}', 'c = $1::float4', "c = '44.5'::float4"],
])(
  'the common value of a %s column, %s, is written under a float cast only if the cast holds it',
  async (type, common, sql, bound) => {
    const row = statsRow(type, { common_vals: common, common_freqs: [0.5] });
    const bind = bindParams(columnStatsDriver({ t: ['c'] }, { 't.c': row }));

    await expect(bind.replaceParameters(`SELECT 1 FROM t WHERE ${sql}`)).resolves.toBe(
      `SELECT 1 FROM t WHERE ${bound}`
    );
  }
);

test('a common value out of range for the element of an array cast is not written', async () => {
  const row = statsRow('int8', { common_vals: '{9007199254740993}', common_freqs: [0.5] });
  const bind = bindParams(columnStatsDriver({ t: ['c'] }, { 't.c': row }));

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE c = ANY($1::int[])')).resolves.toBe(
    "SELECT 1 FROM t WHERE c = ANY(ARRAY['44']::int[])"
  );
});

test('a typed literal of another type does not take a common value of the column', async () => {
  const row = statsRow('text', { common_vals: '{hello}', common_freqs: [0.5] });
  const bind = bindParams(columnStatsDriver({ t: ['c'] }, { 't.c': row }));

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE c = uuid $1')).resolves.toBe(
    "SELECT 1 FROM t WHERE c = uuid '00000000-0000-0000-0000-000000000000'"
  );
});

test('the RANGE frame offset over an integer column is bound to a number', async () => {
  const bind = bindParams(columnStatsDriver({ t: ['n'] }, { 't.n': statsRow('int4') }));

  await expect(bind.replaceParameters('SELECT count(*) OVER (ORDER BY n RANGE $1 PRECEDING) FROM t')).resolves.toBe(
    'SELECT count(*) OVER (ORDER BY n RANGE 44 PRECEDING) FROM t'
  );
});

test('a cast to a type with no constant takes a value of the compared column that it accepts', async () => {
  const emb = { ...NO_VALUES, ...typeRow('vector', 'public'), common_vals: '{"[1,2]"}', common_freqs: [0.5] };
  const bind = bindParams(columnStatsDriver({ t: ['emb'] }, { 't.emb': emb }));

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE emb <-> $1::vector < 1')).resolves.toBe(
    "SELECT 1 FROM t WHERE emb <-> '[1,2]'::vector < 1"
  );
});

test('a cast element of an array column is not bound to the whole array of a common value', async () => {
  const tags = statsRow('_text', { common_vals: '{"{a,b}"}', common_freqs: [0.5] });
  const bind = bindParams(columnStatsDriver({ t: ['tags'] }, { 't.tags': tags }));

  await expect(
    bind.replaceParameters('SELECT 1 FROM t WHERE $1::text = ANY(tags) OR tags @> ARRAY[$2]::text[]')
  ).resolves.toBe("SELECT 1 FROM t WHERE 'sample_value'::text = ANY(tags) OR tags @> ARRAY['sample_value']::text[]");
});

test('a column cast to text gives the value compared with it', async () => {
  const bind = bindParams(statsDriver({ ...TEXT, ...NO_VALUES, common_vals: '{alice}', common_freqs: [0.5] }));

  await expect(bind.replaceParameters('SELECT id FROM t WHERE name::text = $1')).resolves.toBe(
    "SELECT id FROM t WHERE name::text = 'alice'"
  );
});

test('a value a distance operator compares with a column is a value of that column', async () => {
  const emb = { ...NO_VALUES, ...typeRow('vector', 'public'), common_vals: '{"[1,2]"}', common_freqs: [0.5] };
  const bind = bindParams(columnStatsDriver({ t: ['emb'] }, { 't.emb': emb }));

  await expect(bind.replaceParameters('SELECT 1 FROM t ORDER BY emb <-> $1')).resolves.toBe(
    "SELECT 1 FROM t ORDER BY emb <-> '[1,2]'"
  );
});

test('the container of a timestamp column is bound to the unbounded range', async () => {
  const bind = bindParams(columnStatsDriver({ t: ['c'] }, { 't.c': statsRow('timestamp') }));

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE c <@ $1')).resolves.toBe(
    `SELECT 1 FROM t WHERE c <@ '(,)'::"pg_catalog"."tsrange"`
  );
});

test.each([
  ['inet', `c << '0.0.0.0'::"pg_catalog"."inet"`],
  ['int4', "c << '44'"],
])('the right side of << beside a column of type %s is bound as %s', async (type, bound) => {
  const bind = bindParams(columnStatsDriver({ t: ['c'] }, { 't.c': statsRow(type) }));

  await expect(bind.replaceParameters('SELECT 1 FROM t WHERE c << $1')).resolves.toBe(`SELECT 1 FROM t WHERE ${bound}`);
});

test('a column behind a chain of 3000 CTEs is left unplaced instead of overflowing the stack', async () => {
  const chain = Array.from({ length: 3000 }, (_, index) => `c${index + 1} AS (SELECT x FROM c${index})`).join(', ');
  const sql = `WITH c0 AS (SELECT x FROM t), ${chain} SELECT 1 FROM c3000 WHERE x = $1`;

  await expect(bindParams(noDatabase).replaceParameters(sql)).resolves.toBe(sql.replace('$1', "'44'"));
});

test('Postgres is asked about the untyped parameters only, each occurrence under its own number', async () => {
  const executor = catalogExecutor({ t: ['name'] }, () => [], { parameterTypes: () => Promise.resolve([]) });

  await bindParams(executor).replaceParameters(
    "SELECT 'žluťoučký 🐎' FROM t WHERE name LIKE $2 AND lower(name) = $1 AND $3::int > length(name) AND upper(name) = $1"
  );

  expect(executor.parameterTypes).toHaveBeenCalledExactlyOnceWith(
    "SELECT 'žluťoučký 🐎' FROM t WHERE name LIKE '%sample%' AND lower(name) = $1 AND '44'::int > length(name) AND upper(name) = $2"
  );
});

/** Binds a query whose parameters Postgres infers to have the types of `rows`, in order. */
async function bindInferred(query: string, rows: readonly Row[]): Promise<string> {
  const executor = catalogExecutor(
    {},
    (sql) => rows.filter((_row, index) => sql.includes(`COALESCE(${index + 1}::oid`)),
    { parameterTypes: () => Promise.resolve(rows.map((_row, index) => index + 1)) }
  );
  return await bindParams(executor).replaceParameters(query);
}

test('the type Postgres infers decides the value, and a number passed to a function is 1', async () => {
  await expect(bindInferred('SELECT round(1.5, $1), isfinite($2)', [statsRow('int4'), statsRow('date')])).resolves.toBe(
    `SELECT round(1.5, '1'::"pg_catalog"."int4"), isfinite('2023-01-01'::"pg_catalog"."date")`
  );
});

test('the bounds of a BETWEEN with an inferred type differ', async () => {
  await expect(
    bindInferred('SELECT 1 FROM t WHERE length(a) BETWEEN $1 AND $2', [statsRow('int4'), statsRow('int4')])
  ).resolves.toBe(`SELECT 1 FROM t WHERE length(a) BETWEEN '10'::"pg_catalog"."int4" AND '20'::"pg_catalog"."int4"`);
});

test('an inferred type outside pg_catalog that shares a built-in name is bound to NULL', async () => {
  await expect(bindInferred('SELECT f($1)', [{ ...NO_VALUES, ...typeRow('point', 'public') }])).resolves.toBe(
    'SELECT f(NULL)'
  );
});

test.each([
  [
    'a cast or a column types every parameter',
    'SELECT 1 FROM t WHERE n = $1 AND $2::int > 0 LIMIT $3',
    `SELECT 1 FROM t WHERE n = '44'::"pg_catalog"."int4" AND '44'::int > 0 LIMIT 100`,
  ],
  ['the query has several statements', 'SELECT lower($1); SELECT 2', "SELECT lower('44'); SELECT 2"],
  ['a parameter is only tested for NULL', 'SELECT 1 FROM t WHERE $1 IS NULL', "SELECT 1 FROM t WHERE '44' IS NULL"],
])('Postgres is not asked for types when %s', async (_when, sql, bound) => {
  const executor = catalogExecutor({ t: ['n'] }, () => [statsRow('int4')]);

  await expect(bindParams(executor).replaceParameters(sql)).resolves.toBe(bound);

  expect(executor.parameterTypes).not.toHaveBeenCalled();
});

/** The text Postgres is asked about for the types of the parameters of `query`. */
async function askedText(query: string): Promise<string | undefined> {
  const executor = catalogExecutor({}, () => [], { parameterTypes: () => Promise.resolve([]) });
  await bindParams(executor).replaceParameters(query);
  return executor.parameterTypes.mock.calls[0]?.[0];
}

test('the copies of an expression in the select list and GROUP BY are asked about under one number', async () => {
  await expect(askedText('SELECT to_char(a, $1) FROM t GROUP BY to_char(a, $2)')).resolves.toBe(
    'SELECT to_char(a, $1) FROM t GROUP BY to_char(a, $1)'
  );
});

test('expressions that differ in a column are asked about under their own numbers', async () => {
  await expect(askedText('SELECT to_char(a, $1) FROM t GROUP BY to_char(b, $2)')).resolves.toBe(
    'SELECT to_char(a, $1) FROM t GROUP BY to_char(b, $2)'
  );
});

test.each([
  ['position', 'SELECT to_char(a, $1) FROM t GROUP BY 1 HAVING to_char(a, $2) IS NOT NULL'],
  ['output name', 'SELECT to_char(a, $1) AS k FROM t GROUP BY k HAVING to_char(a, $2) IS NOT NULL'],
])('a GROUP BY %s links the expression it names with a copy in HAVING', async (_by, sql) => {
  await expect(askedText(sql)).resolves.toBe(sql.replace('$2', '$1'));
});

test('a GROUP BY item that is only a parameter links no parameters', async () => {
  await expect(askedText('SELECT round(1.5, $1), lower($2) FROM t GROUP BY $3')).resolves.toMatch(
    /^SELECT round\(1\.5, \$1\), lower\(\$2\) FROM t/u
  );
});

/** An executor whose Postgres refuses a text that matches `refused`, and infers int4 for the parameters of any other. */
function refusingExecutor(refused: RegExp) {
  return catalogExecutor({}, () => [statsRow('int4')], {
    parameterTypes: (text) =>
      refused.test(text)
        ? Promise.reject(databaseError('could not determine data type of parameter $1', '42P18'))
        : Promise.resolve([...new Set(text.match(/\$\d+/gu))].map(() => 1)),
  });
}

test('a parameter without a type leaves the others their inferred types', async () => {
  const executor = refusingExecutor(/count\(\$/u);

  await expect(
    bindParams(executor).replaceParameters('SELECT round(1.5, $1), count($2), round(2.5, $3)')
  ).resolves.toBe(`SELECT round(1.5, '1'::"pg_catalog"."int4"), count('44'), round(2.5, '1'::"pg_catalog"."int4")`);
});

test('a statement refused with no parameters left is not asked about again', async () => {
  const executor = refusingExecutor(/./u);

  await bindParams(executor).replaceParameters('SELECT lower($1), lower($2)');

  expect(executor.parameterTypes).toHaveBeenCalledTimes(2);
});

test('the attempts to infer types stop at 20 for one query', async () => {
  const executor = refusingExecutor(/\$/u);
  const sql = `SELECT ${Array.from({ length: 30 }, (_, index) => `lower($${index + 1})`).join(', ')}`;

  await expect(bindParams(executor).replaceParameters(sql)).resolves.toBe(sql.replaceAll(/\$\d+/gu, "'44'"));

  expect(executor.parameterTypes).toHaveBeenCalledTimes(20);
});

test('a cancellation on a later attempt fails the binding', async () => {
  const executor = refusingExecutor(/./u);
  const failure = new QueryCancelledError();
  executor.parameterTypes
    .mockRejectedValueOnce(databaseError('could not determine data type of parameter $1', '42P18'))
    .mockRejectedValueOnce(failure);

  await expect(bindParams(executor).replaceParameters('SELECT lower($1), lower($2)')).rejects.toBe(failure);
});

test.each([
  ['Postgres rejects the statement', databaseError('function lower(unknown) is not unique', '42725')],
  ['the call is refused', new CallRefusedError('refused')],
  ['the statement does not parse', new SqlParseError('syntax error')],
])('when %s during type inference, the value is guessed', async (_when, failure) => {
  const executor = catalogExecutor({}, () => [], { parameterTypes: () => Promise.reject(failure) });

  await expect(bindParams(executor).replaceParameters('SELECT lower($1)')).resolves.toBe("SELECT lower('44')");
});

test('when Postgres refuses the lookup of an inferred type, the value is guessed', async () => {
  const executor = catalogExecutor(
    {},
    () => {
      throw databaseError('permission denied for table pg_type', '42501');
    },
    { parameterTypes: () => Promise.resolve([25]) }
  );

  await expect(bindParams(executor).replaceParameters('SELECT lower($1)')).resolves.toBe("SELECT lower('44')");
});

const INTERRUPTIONS: readonly (readonly [string, Error])[] = [
  ['a cancellation', new QueryCancelledError()],
  ['a timeout', new QueryTimeoutError(30)],
  ['a lock timeout', databaseError('canceling statement due to lock timeout', '55P03')],
  ['a lost connection', new Error('Connection terminated unexpectedly')],
];

test.each(INTERRUPTIONS)('%s during type inference fails the binding', async (_what, failure) => {
  const executor = catalogExecutor({}, () => [], { parameterTypes: () => Promise.reject(failure) });

  await expect(bindParams(executor).replaceParameters('SELECT lower($1)')).rejects.toBe(failure);
});

test.each(INTERRUPTIONS)('%s during the lookup of an inferred type fails the binding', async (_what, failure) => {
  const executor = catalogExecutor(
    {},
    () => {
      throw failure;
    },
    { parameterTypes: () => Promise.resolve([25]) }
  );

  await expect(bindParams(executor).replaceParameters('SELECT lower($1)')).rejects.toBe(failure);
});
