import { expect, test } from 'vitest';

import { inferParameterTypes } from '../../../src/sql/parameter-types.ts';
import { SqlParseError } from '../../../src/sql/pg-ast.ts';
import type { Row } from '../../../src/sql/sql-driver.ts';
import { CallRefusedError, QueryCancelledError, QueryTimeoutError } from '../../../src/sql/sql-driver.ts';
import { catalogExecutor } from '../../support/catalog.ts';
import { databaseError } from '../../support/fake-pool.ts';
import { bindParams, NO_VALUES, statsRow, typeRow } from '../../support/profile-rows.ts';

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
async function askedText(query: string, catalog: Record<string, string[]> = {}): Promise<string | undefined> {
  const executor = catalogExecutor(catalog, () => [], { parameterTypes: () => Promise.resolve([]) });
  await bindParams(executor).replaceParameters(query);
  return executor.parameterTypes.mock.calls[0]?.[0];
}

test.each([
  [
    'the copies of an expression in the select list and GROUP BY share a number',
    'SELECT to_char(a, $1) FROM t GROUP BY to_char(a, $2)',
    'SELECT to_char(a, $1) FROM t GROUP BY to_char(a, $1)',
  ],
  [
    'expressions that differ in a column keep their own numbers',
    'SELECT to_char(a, $1) FROM t GROUP BY to_char(b, $2)',
    'SELECT to_char(a, $1) FROM t GROUP BY to_char(b, $2)',
  ],
  [
    'a GROUP BY position links the expression it names with a copy in HAVING',
    'SELECT to_char(a, $1) FROM t GROUP BY 1 HAVING to_char(a, $2) IS NOT NULL',
    'SELECT to_char(a, $1) FROM t GROUP BY 1 HAVING to_char(a, $1) IS NOT NULL',
  ],
  [
    'a GROUP BY output name links the expression it names with a copy in HAVING',
    'SELECT to_char(a, $1) AS k FROM t GROUP BY k HAVING to_char(a, $2) IS NOT NULL',
    'SELECT to_char(a, $1) AS k FROM t GROUP BY k HAVING to_char(a, $1) IS NOT NULL',
  ],
  [
    'a GROUP BY in a subquery in FROM links the copies of that subquery',
    'SELECT * FROM (SELECT to_char(a, $1) FROM t GROUP BY to_char(a, $2)) AS s',
    'SELECT * FROM (SELECT to_char(a, $1) FROM t GROUP BY to_char(a, $1)) AS s',
  ],
  [
    'an expression of a subquery keeps its own number beside an equal one that the outer query groups by',
    'SELECT a + $1 FROM t GROUP BY 1 HAVING EXISTS (SELECT 1 FROM u WHERE a + $2 > 0)',
    'SELECT a + $1 FROM t GROUP BY 1 HAVING EXISTS (SELECT 1 FROM u WHERE a + $2 > 0)',
  ],
  [
    'a copy in a named window shares the number',
    'SELECT to_char(a, $1), count(*) OVER w FROM t GROUP BY 1 WINDOW w AS (ORDER BY to_char(a, $2))',
    'SELECT to_char(a, $1), count(*) OVER w FROM t GROUP BY 1 WINDOW w AS (ORDER BY to_char(a, $1))',
  ],
  [
    'three copies with two parameters each share two numbers in order',
    'SELECT f(a + $1, $2) FROM t GROUP BY f(a + $3, $4) ORDER BY f(a + $5, $6)',
    'SELECT f(a + $1, $2) FROM t GROUP BY f(a + $1, $2) ORDER BY f(a + $1, $2)',
  ],
  [
    'copies that name their table with and without its schema share a number',
    'SELECT to_char(t.a, $1) FROM public.t GROUP BY to_char(public.t.a, $2) ORDER BY to_char(a, $3)',
    'SELECT to_char(t.a, $1) FROM public.t GROUP BY to_char(public.t.a, $1) ORDER BY to_char(a, $1)',
  ],
  [
    'a copy that writes the schema its FROM leaves out shares the number',
    'SELECT to_char(created, $1) FROM s GROUP BY to_char(public.s.created, $2)',
    'SELECT to_char(created, $1) FROM s GROUP BY to_char(public.s.created, $1)',
  ],
  [
    'columns of same-named tables in two schemas keep their own numbers',
    'SELECT to_char(a.t.x, $1) FROM a.t, b.t GROUP BY to_char(b.t.x, $2)',
    'SELECT to_char(a.t.x, $1) FROM a.t, b.t GROUP BY to_char(b.t.x, $2)',
  ],
  [
    'a copy that names a column by its join alias shares the number',
    'SELECT to_char(j.created, $1) FROM (s JOIN u ON true) AS j GROUP BY to_char(created, $2)',
    'SELECT to_char(j.created, $1) FROM (s JOIN u ON true) AS j GROUP BY to_char(created, $1)',
  ],
  [
    'a copy that names a column by the alias of a USING clause shares the number',
    'SELECT to_char(x.created, $1) FROM s JOIN u USING (created) AS x GROUP BY to_char(created, $2)',
    'SELECT to_char(x.created, $1) FROM s JOIN u USING (created) AS x GROUP BY to_char(created, $1)',
  ],
  [
    'the alias of a USING clause elsewhere in the query does not part the copies of a column it names',
    'SELECT to_char(s.created, $1) FROM s JOIN u USING (created) AS x WHERE x.created IS NOT NULL GROUP BY to_char(created, $2)',
    'SELECT to_char(s.created, $1) FROM s JOIN u USING (created) AS x WHERE x.created IS NOT NULL GROUP BY to_char(created, $1)',
  ],
  [
    'a column outside a USING clause with an alias shares the number with and without its table',
    'SELECT to_char(s.n, $1) FROM s JOIN u USING (created) AS x GROUP BY to_char(n, $2)',
    'SELECT to_char(s.n, $1) FROM s JOIN u USING (created) AS x GROUP BY to_char(n, $1)',
  ],
  [
    'a copy that casts to a type in pg_catalog shares the number',
    'SELECT round(n, $1)::text FROM s GROUP BY round(n, $2)::pg_catalog.text',
    'SELECT round(n, $1)::text FROM s GROUP BY round(n, $1)::pg_catalog.text',
  ],
  [
    'copies that hold a list share a number',
    'SELECT f(ARRAY[a, $1]) FROM t GROUP BY f(ARRAY[a, $2])',
    'SELECT f(ARRAY[a, $1]) FROM t GROUP BY f(ARRAY[a, $1])',
  ],
  [
    'the ORDER BY of an aggregate with DISTINCT shares a number with its argument',
    'SELECT array_agg(DISTINCT a + $1 ORDER BY a + $2) FROM t',
    'SELECT array_agg(DISTINCT a + $1 ORDER BY a + $1) FROM t',
  ],
])('%s', async (_what, sql, asked) => {
  await expect(askedText(sql)).resolves.toBe(asked);
});

test.each([
  [
    'an unqualified outer column in a subquery with its own FROM shares the number',
    'SELECT count(*) FROM s GROUP BY to_char(created, $1) HAVING EXISTS (SELECT 1 FROM u WHERE to_char(created, $2) IS NOT NULL)',
    'SELECT count(*) FROM s GROUP BY to_char(created, $1) HAVING EXISTS (SELECT 1 FROM u WHERE to_char(created, $1) IS NOT NULL)',
  ],
  [
    'a repeated subquery copied into deeper ones shares the number',
    'SELECT (SELECT (SELECT max(k) FROM u WHERE length(k) > round(n, $1))) FROM s GROUP BY (SELECT max(k) FROM u WHERE length(k) > round(n, $2))',
    'SELECT (SELECT (SELECT max(k) FROM u WHERE length(k) > round(n, $1))) FROM s GROUP BY (SELECT max(k) FROM u WHERE length(k) > round(n, $1))',
  ],
  [
    'a column that the subquery and the outer query both have belongs to the subquery',
    'SELECT round(k, $1) FROM s GROUP BY 1 HAVING EXISTS (SELECT 1 FROM u WHERE round(k, $2) > 0)',
    'SELECT round(k, $1) FROM s GROUP BY 1 HAVING EXISTS (SELECT 1 FROM u WHERE round(k, $2) > 0)',
  ],
  [
    'a column that a derived table of the subquery may have is not taken for the outer one',
    'SELECT round(n, $1) FROM s GROUP BY 1 HAVING EXISTS (SELECT 1 FROM (SELECT 1 AS n) AS d WHERE round(n, $2) > 0)',
    'SELECT round(n, $1) FROM s GROUP BY 1 HAVING EXISTS (SELECT 1 FROM (SELECT 1 AS n) AS d WHERE round(n, $2) > 0)',
  ],
  [
    'a column of a table beside a join with an alias shares the number with and without its qualifier',
    'SELECT to_char(s.created, $1) FROM (u JOIN u AS v ON true) AS j, s GROUP BY to_char(created, $2)',
    'SELECT to_char(s.created, $1) FROM (u JOIN u AS v ON true) AS j, s GROUP BY to_char(created, $1)',
  ],
  [
    'a name that a join alias hides in a subquery is that of the outer table',
    'SELECT count(*) FROM s GROUP BY to_char(s.created, $1) HAVING EXISTS (SELECT 1 FROM (u AS s JOIN u AS v ON true) AS j WHERE to_char(s.created, $2) IS NOT NULL)',
    'SELECT count(*) FROM s GROUP BY to_char(s.created, $1) HAVING EXISTS (SELECT 1 FROM (u AS s JOIN u AS v ON true) AS j WHERE to_char(s.created, $1) IS NOT NULL)',
  ],
])('%s', async (_what, sql, asked) => {
  await expect(askedText(sql, { s: ['created', 'n', 'k'], u: ['k'] })).resolves.toBe(asked);
});

/** `head`, then an outer column grouped by and copied into the subquery `inner`, with the two parameter numbers. */
function outerCopy(head: string, inner: string, copy: '$1' | '$2'): string {
  return `${head} GROUP BY to_char(created, $1) HAVING EXISTS (SELECT 1 ${inner} WHERE to_char(created, ${copy}) IS NOT NULL)`;
}

test.each([
  ['a derived table', 'SELECT count(*) FROM (SELECT created FROM s) AS d', 'FROM u'],
  ['a CTE', 'WITH c AS (SELECT created FROM s) SELECT count(*) FROM c', 'FROM u'],
  ['two tables the catalog does not know', 'SELECT count(*) FROM x, y', 'FROM u'],
  [
    'a column of the outer query, past a derived table that does not list it',
    'SELECT count(*) FROM s',
    'FROM (SELECT k FROM u) AS d',
  ],
  [
    'a column of the outer query, past a CTE that does not list it',
    'WITH c AS (SELECT 1 AS x) SELECT count(*) FROM s',
    'FROM c',
  ],
  [
    'a column of the outer query, past column aliases that rename it',
    'SELECT count(*) FROM s',
    'FROM (SELECT 1 AS created) AS d(x)',
  ],
  [
    'a column of the outer query, past outputs without a written name',
    'SELECT count(*) FROM s',
    'FROM (SELECT count(*), k::text, 1::int, 2, 3 + 4 FROM u GROUP BY k) AS d, (VALUES (1)) AS v',
  ],
])('an outer column copied into a subquery shares the number: %s', async (_what, head, inner) => {
  await expect(askedText(outerCopy(head, inner, '$2'), { s: ['created'], u: ['k'] })).resolves.toBe(
    outerCopy(head, inner, '$1')
  );
});

test('`s.t` reaches the outer table past an inner item with the alias `t`', async () => {
  const sql = (copy: string) =>
    `SELECT to_char(created, $1) FROM s GROUP BY 1 HAVING EXISTS (SELECT 1 FROM u AS s WHERE to_char(public.s.created, ${copy}) IS NOT NULL)`;

  await expect(askedText(sql('$2'), { s: ['created'], u: ['k'] })).resolves.toBe(sql('$1'));
});

test.each([
  ['casts to types of different schemas', 'SELECT round(n, $1)::text FROM s GROUP BY round(n, $2)::other.text'],
  [
    'columns of two join aliases',
    'SELECT to_char(j.x, $1) FROM (a JOIN b ON true) AS j, (c JOIN d ON true) AS k GROUP BY to_char(k.x, $2)',
  ],
  [
    'an outer column and one that unknown tables of the subquery may have',
    'SELECT to_char(created, $1) FROM s GROUP BY 1 HAVING EXISTS (SELECT 1 FROM x, y WHERE to_char(created, $2) IS NOT NULL)',
  ],
  [
    'an outer column and one that the SEARCH clause of a CTE adds',
    'WITH RECURSIVE c AS (SELECT 1 AS x UNION ALL SELECT x + 1 FROM c) SEARCH DEPTH FIRST BY x SET created SELECT to_char(created, $1) FROM s GROUP BY 1 HAVING EXISTS (SELECT 1 FROM c WHERE to_char(created, $2) IS NOT NULL)',
  ],
  [
    'an outer column and one that the CYCLE clause of a CTE adds',
    'WITH RECURSIVE c AS (SELECT 1 AS x UNION ALL SELECT x + 1 FROM c) CYCLE x SET created USING path SELECT to_char(created, $1) FROM s GROUP BY 1 HAVING EXISTS (SELECT 1 FROM c WHERE to_char(created, $2) IS NOT NULL)',
  ],
  ...[
    ['a set operation', '(SELECT 1 AS created UNION SELECT 2) AS d'],
    ['a VALUES list', '(VALUES (1)) AS d(created)'],
    ['a star', '(SELECT * FROM x) AS d'],
    ['a function call', '(SELECT created(k) FROM u) AS d'],
    ['a cast', '(SELECT 1::int::created) AS d'],
    ['a cast of a column', '(SELECT created::text::int FROM x) AS d'],
    ['an expression without a predictable name', '(SELECT CASE WHEN true THEN 1 END) AS d'],
    ['an output after the renamed ones', '(SELECT 1 AS created, 2 AS created) AS d(x)'],
  ].map(([what, item]) => [
    `an outer column and one that ${what} may name`,
    `SELECT to_char(created, $1) FROM s GROUP BY 1 HAVING EXISTS (SELECT 1 FROM ${item} WHERE to_char(created, $2) IS NOT NULL)`,
  ]),
])('%s keep their own parameter numbers', async (_what, sql) => {
  await expect(askedText(sql, { s: ['created', 'n'] })).resolves.toBe(sql);
});

test('after a refusal, the expressions of one shape are asked about under one number', async () => {
  const executor = refusingExecutor(/\$2/u);
  const sql = (copy: string) =>
    `SELECT to_char(created, $1) FROM s GROUP BY 1 HAVING EXISTS (SELECT 1 FROM x, y WHERE to_char(created, ${copy}) IS NOT NULL)`;

  await expect(bindParams(executor).replaceParameters(sql('$2'))).resolves.not.toContain('$');

  expect(executor.parameterTypes.mock.calls.map(([text]) => text)).toStrictEqual([sql('$2'), sql('$1')]);
});

test('expressions of one shape that need different types both get theirs', async () => {
  // `count($n)` has no type, and the two `round` calls are refused under one number.
  const executor = refusingExecutor(/count\(\$|(?<number>\$\d+)\).*\k<number>\)/u);

  await expect(
    bindParams(executor).replaceParameters('SELECT round(a.t.x, $1), count($2) FROM a.t, b.t GROUP BY round(b.t.x, $3)')
  ).resolves.toBe(
    `SELECT round(a.t.x, '1'::"pg_catalog"."int4"), count('44') FROM a.t, b.t GROUP BY round(b.t.x, '1'::"pg_catalog"."int4")`
  );
});

test('a refused statement whose possible copies are its sure ones is not asked about them again', async () => {
  const executor = refusingExecutor(/./u);

  await bindParams(executor).replaceParameters('SELECT to_char(a, $1), lower($2) FROM t GROUP BY to_char(a, $3)');

  expect(executor.parameterTypes.mock.calls.map(([text]) => text)).toStrictEqual([
    'SELECT to_char(a, $1), lower($2) FROM t GROUP BY to_char(a, $1)',
    'SELECT to_char(a, NULL), lower(NULL) FROM t GROUP BY to_char(a, NULL)',
  ]);
});

/** A query over `s` that selects and groups by `calls` of `round(n, $i)` inside `levels` subqueries over `u`. */
function nestedCopies(levels: number, calls: number): { readonly written: string; readonly linked: string } {
  let expression = `ARRAY[${Array.from<string>({ length: calls }).fill('round(n, ?)').join(', ')}]`;
  for (let level = 0; level < levels; level += 1) {
    expression = `(SELECT ${expression} FROM u)`;
  }
  const parameters = expression.split('?').length - 1;
  const numbered = (first: number): string =>
    expression
      .split('?')
      .map((part, index) => (index === 0 ? part : `$${first + index - 1}${part}`))
      .join('');
  return {
    written: `SELECT ${numbered(1)} FROM s GROUP BY ${numbered(parameters + 1)}`,
    linked: `SELECT ${numbered(1)} FROM s GROUP BY ${numbered(1)}`,
  };
}

// Deep and wide, so that numbering a tree again at each node of it times out.
test('a GROUP BY with 200 nested subqueries around 4000 calls is bound instead of blocking the server', async () => {
  const { written, linked } = nestedCopies(200, 4000);

  await expect(askedText(written, { s: ['n'], u: ['k'] })).resolves.toBe(linked);
});

// Reading the outputs of the CTE again for each reference to it times out.
test('a CTE with 12000 outputs that 8000 subqueries read is bound instead of blocking the server', async () => {
  const outputs = Array.from({ length: 12_000 }, (_, index) => `1 AS c${index}`).join(', ');
  const sql = (copy: (index: number) => number) => {
    const reads = Array.from({ length: 8000 }, (_, index) => `(SELECT round(n, $${copy(index)}) FROM c)`).join(', ');
    return `WITH c AS (SELECT ${outputs}) SELECT ${reads} FROM s GROUP BY round(n, $${copy(8000)})`;
  };

  await expect(
    askedText(
      sql((index) => index + 1),
      { s: ['n'] }
    )
  ).resolves.toBe(sql(() => 1));
});

test('8000 possible copies that Postgres first refuses are bound instead of blocking the server', async () => {
  const reads = Array.from({ length: 8000 }, (_, index) => `(SELECT round(n, $${index + 1}) FROM x, y)`);
  const sql = `SELECT ${reads.join(', ')} FROM s GROUP BY round(n, $8001)`;
  const executor = refusingExecutor(/\$2/u);

  await expect(bindParams(executor).replaceParameters(sql)).resolves.toBe(
    sql.replaceAll(/\$\d+/gu, `'1'::"pg_catalog"."int4"`)
  );
  expect(executor.parameterTypes).toHaveBeenCalledTimes(2);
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

// The pair takes numbers only, `age() + ?` takes no number, `max(day) + ?` no NULL and `max(n) + ?` no interval.
test.each([
  ['a numeric', 'max(n)', /max\(n\) \+ '1 day'/u],
  ['a date', 'max(day)', /max\(day\) \+ NULL/u],
])(
  'a pair of parameters beside an interval addend and %s addend leaves those their types',
  async (_what, max, refused) => {
    const pair = /(?:\$\d+|NULL|'1 day'::interval) \+ (?:\$\d+|NULL|'1 day'::interval) > 0/u;
    const interval = /created\)\) \+ 44/u;
    const executor = refusingExecutor(new RegExp([pair, interval, refused].map(({ source }) => source).join('|'), 'u'));

    await expect(
      bindParams(executor).replaceParameters(
        `SELECT count(*) FROM t HAVING $1 + $2 > 0 AND age(max(created)) + $3 > '1 day'::interval AND ${max} + $4 > 0`
      )
    ).resolves.toContain(
      `age(max(created)) + '1'::"pg_catalog"."int4" > '1 day'::interval AND ${max} + '1'::"pg_catalog"."int4" > 0`
    );
  }
);

/**
 * An executor whose Postgres refuses a statement at the leftmost match of `refused`, and infers int4 for the parameters
 * of any other. The refusal says where that is unless `placed` is false.
 */
function placingExecutor(refused: readonly RegExp[], { placed = true } = {}) {
  return catalogExecutor({}, () => [statsRow('int4')], {
    parameterTypes: (text) => {
      let parameters: number[] = [];
      return inferParameterTypes(
        {
          transaction: (body) =>
            body({
              executeResultSet: (sql) => {
                const places = refused.flatMap((pattern) => pattern.exec(sql)?.index ?? []);
                if (places.length > 0) {
                  const error = databaseError('operator is not unique', '42725');
                  if (placed) {
                    const before = sql.slice(0, Math.min(...places)).match(/[^]/gu) ?? [];
                    error.position = String(before.length + 1);
                  }
                  return Promise.reject(error);
                }
                if (sql.startsWith('PREPARE')) {
                  parameters = [...new Set(sql.match(/\$\d+/gu))].map(() => 1);
                }
                return Promise.resolve({ columns: [], rows: [{ parameter_types: parameters }] });
              },
              executeTable: () => Promise.reject(new Error('not used')),
            }),
        },
        text,
        {}
      );
    },
  });
}

/** A number takes no interval, a date no NULL and no untyped parameter, an interval no number; `count` types nothing. */
const ADDEND_REFUSALS = [
  /(?<=max\(n\) )\+ '1 day'/u,
  /(?<=max\(day\) )\+ (?:NULL|\$)/u,
  /(?<=age\(max\(created\)\) )\+ '?44/u,
  /count\(\$/u,
];

const MIXED_ADDENDS = `max(n) + $1 > 0 AND max(day) + $2 > '2020-01-01' AND age(max(created)) + $3 > '1 day'::interval AND count($4) > 0`;

test.each([
  ['', ''],
  [' after multi-byte text', "'žluťoučký 🐎' <> '' AND "],
])('each addend gets a stand-in of its own, so the others get their types%s', async (_where, head) => {
  const executor = placingExecutor(ADDEND_REFUSALS);

  await expect(
    bindParams(executor).replaceParameters(`SELECT count(*) FROM t HAVING ${head}${MIXED_ADDENDS}`)
  ).resolves.toBe(
    `SELECT count(*) FROM t HAVING ${head}max(n) + '1'::"pg_catalog"."int4" > 0 AND max(day) + 44 > '2020-01-01' AND age(max(created)) + '1'::"pg_catalog"."int4" > '1 day'::interval AND count('44') > 0`
  );
});

test.each([
  ['after', "current_date - $1 > '2020-01-01'", "current_date - 44 > '2020-01-01'"],
  ['before', "'2020-01-01' < current_date - $1", "'2020-01-01' < current_date - 44"],
])('a refusal placed at a literal %s the addend moves that addend', async (_where, condition, bound) => {
  const executor = placingExecutor([
    /'2020-01-01'(?= < current_date - (?:NULL|\$))/u,
    /(?<=current_date - (?:NULL|\$\d) > )'2020-01-01'/u,
    ...ADDEND_REFUSALS,
  ]);

  await expect(
    bindParams(executor).replaceParameters(
      `SELECT count(*) FROM t HAVING ${condition} AND max(n) + $2 > 0 AND age(max(created)) + $3 > '1 day'::interval`
    )
  ).resolves.toBe(
    `SELECT count(*) FROM t HAVING ${bound} AND max(n) + '1'::"pg_catalog"."int4" > 0 AND age(max(created)) + '1'::"pg_catalog"."int4" > '1 day'::interval`
  );
});

test('the possible copies of an addend take its stand-in together', async () => {
  // Refused at the NULL, and without a place when the two copies differ.
  const executor = placingExecutor([/(?<=created )\+ NULL/u, /count\(\$/u, /created \+ \$/u]);
  const differing = /^(?=.*created \+ 44)(?=.*created \+ NULL)/u;
  const sql =
    'SELECT created + $1 FROM s GROUP BY 1 HAVING EXISTS (SELECT 1 FROM x, y WHERE created + $2 IS NOT NULL) AND count($3) > 0';
  const ask = executor.parameterTypes.getMockImplementation();
  executor.parameterTypes.mockImplementation(async (text, options) => {
    if (differing.test(text)) {
      throw databaseError('column "s.created" must appear in the GROUP BY clause', '42803');
    }
    return (await ask?.(text, options)) ?? [];
  });

  await bindParams(executor).replaceParameters(sql);

  expect(executor.parameterTypes.mock.calls.map(([text]) => text)).toContain(
    sql.replace('$1', '44').replace('$2', '44').replace('$3', '$1')
  );
});

test('a lock timeout that Postgres places at a table fails the binding at once', async () => {
  const failure = databaseError('canceling statement due to lock timeout', '55P03');
  failure.position = '60';
  const executor = catalogExecutor({}, () => [], {
    parameterTypes: (text) =>
      inferParameterTypes(
        {
          transaction: (body) =>
            body({
              executeResultSet: () => Promise.reject(failure),
              executeTable: () => Promise.reject(new Error('not used')),
            }),
        },
        text,
        {}
      ),
  });

  await expect(bindParams(executor).replaceParameters('SELECT lower($1), upper($2) FROM t')).rejects.toBe(failure);
  expect(executor.parameterTypes).toHaveBeenCalledOnce();
});

test('a refusal without a position leaves the addends to the stand-ins for all of them', async () => {
  const executor = placingExecutor(ADDEND_REFUSALS, { placed: false });

  await bindParams(executor).replaceParameters(`SELECT count(*) FROM t HAVING ${MIXED_ADDENDS}`);

  // All the parameters, then NULL, the values and intervals as stand-ins.
  expect(executor.parameterTypes).toHaveBeenCalledTimes(4);
});

test('choosing a stand-in for each of many addends stops at 20 attempts', async () => {
  const executor = placingExecutor([/(?<=max\(day\) )\+ (?:NULL|\$|'1 day')/u, /(?<=max\(n\) )\+ '/u]);
  const addends = Array.from({ length: 30 }, (_, index) => `max(day) + $${index + 1} > '2020-01-01'`);

  await bindParams(executor).replaceParameters(
    `SELECT count(*) FROM t HAVING ${addends.join(' AND ')} AND max(n) + $31 > 0`
  );

  expect(executor.parameterTypes).toHaveBeenCalledTimes(20);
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

test('the types found before the attempts run out are kept', async () => {
  const executor = refusingExecutor(/count\(\$/u);
  const counts = Array.from({ length: 30 }, (_, index) => `count($${index + 1})`);
  const rounds = Array.from({ length: 30 }, (_, index) => `round(1.5, $${index + 31})`);

  const bound = await bindParams(executor).replaceParameters(`SELECT ${[...counts, ...rounds].join(', ')}`);

  expect(bound).toContain(rounds.map(() => `round(1.5, '1'::"pg_catalog"."int4")`).join(', '));
  expect(executor.parameterTypes).toHaveBeenCalledTimes(20);
});

test('a query with 2000 repeated expressions is bound instead of blocking the server', async () => {
  const executor = refusingExecutor(/(?!)/u);
  const list = (first: number) => Array.from({ length: 2000 }, (_, index) => `round(c${index}, $${first + index})`);
  const sql = `SELECT ${list(1).join(',')} FROM t GROUP BY ${list(2001).join(',')} ORDER BY ${list(4001).join(',')}`;

  await expect(bindParams(executor).replaceParameters(sql)).resolves.toBe(
    sql.replaceAll(/\$\d+/gu, `'1'::"pg_catalog"."int4"`)
  );
});

test.each([
  ['one wide expression', `SELECT ARRAY[${'a, '.repeat(6000)}lower($1)] FROM t GROUP BY 1${', 1'.repeat(6000)}`],
  ['the last of many columns', `SELECT ${'a, '.repeat(9000)}lower($1) FROM t GROUP BY 9001${', 9001'.repeat(9000)}`],
])('a GROUP BY that names %s thousands of times is bound instead of blocking the server', async (_what, sql) => {
  await expect(bindParams(refusingExecutor(/(?!)/u)).replaceParameters(sql)).resolves.toBe(
    sql.replace('$1', `'1'::"pg_catalog"."int4"`)
  );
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
  expect(executor.parameterTypes).toHaveBeenCalledOnce();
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
