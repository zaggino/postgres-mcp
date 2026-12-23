import { afterAll, beforeAll, expect, test } from 'vitest';

import { errorMessage } from '../../src/errors.ts';
import type { SqlExecutor } from '../../src/sql/safe-sql.ts';
import { queryRows } from '../../src/sql/safe-sql.ts';
import { SqlDriver } from '../../src/sql/sql-driver.ts';
import { describeWithPostgres } from '../support/postgres.ts';
import { bindParams } from '../support/profile-rows.ts';
import { restrictedDriver } from '../support/restricted.ts';

/** A name usable in an identifier, and the SQL of the type. */
const TYPES: readonly (readonly [string, string])[] = [
  ...[
    'uuid json jsonb tsquery inet cidr money bytea oid macaddr macaddr8 bit varbit',
    'int4range int8range numrange daterange tsrange tstzrange',
    'int4multirange int8multirange nummultirange datemultirange tsmultirange tstzmultirange',
    'int2 int4 int8 float4 float8 numeric text varchar bpchar date time timetz timestamp timestamptz interval bool',
    'regconfig regclass jsonpath tsvector xml point box line lseg path polygon circle',
  ]
    .flatMap((line) => line.split(' '))
    .map((type) => [type, type] as const),
  ['enum', 'bind_mood'],
  ['enum_named_line', 'public.line'],
  ['domain', 'bind_quantity'],
  ['int4_array', 'int4[]'],
  ['char_1', 'char(1)'],
  ['varchar_2', 'varchar(2)'],
  ['numeric_3_2', 'numeric(3,2)'],
  ['bit_8', 'bit(8)'],
  ['varbit_4', 'varbit(4)'],
  ['enum_array', 'bind_mood[]'],
];

/** The types with neither `=` nor `<`. */
const UNCOMPARABLE: ReadonlySet<string> = new Set(['json', 'jsonpath', 'xml', 'point', 'polygon']);
/** The types with `=` but no `<`. */
const UNORDERED: ReadonlySet<string> = new Set(['line']);

/** Calls of allowlisted functions whose argument types only Postgres knows. */
const SHAPES: readonly string[] = [
  'length(note) > $1',
  'lower(note) = $1',
  'length(note) BETWEEN $1 AND $2',
  'round(n, $1) > 0',
  "to_char(created, $1) <> ''",
  'make_date($1, $2, $3) > day',
  "to_tsvector($1, note) @@ to_tsquery('a')",
  'jsonb_path_exists(doc, $1)',
  "decode($1, 'hex') = decode(note, 'hex')",
  'n > to_number($1, $2)',
  "n > to_number($1, '999')",
  'n > pg_size_bytes($1)',
  "regexp_replace(note, $1, $2, $3) <> ''",
  "network('10.1.2.3/8') << $1",
  "string_to_array(note, ',') <@ $1",
  '$1 = ANY (ARRAY(SELECT max(day) FROM bind_shapes))',
  "age(created) + $1 > '1 day'::interval",
  `n > (SELECT max(total) FROM (SELECT sum(n) OVER (ORDER BY age(created) RANGE BETWEEN $1 PRECEDING AND CURRENT ROW)
    AS total FROM bind_shapes) AS totals)`,
  'note LIKE $1 AND $2 = (SELECT max(day) FROM bind_shapes)',
];

/** One query to bind and explain, labelled for the failure message. */
interface Position {
  readonly label: string;
  readonly query: string;
  /** Whether Postgres infers a type for each parameter, so that no value is guessed. */
  readonly inferred?: boolean;
  /** Set when no value is to be guessed, where some parameters take their values from a column instead. */
  readonly unguessed?: boolean;
}

/** A guessed number as bound, bare or quoted and without a cast; `44` inside a column's value does not count. */
const GUESSED_NUMBER = /(?<![\d{-])'?44'?(?![\d}:'-])/u;

/** Postgres cannot type the parameter added to `max(day)`, so this is the one guess a mixed position may hold. */
const DAY_ADDEND_GUESS = /max\(day\) \+ '?44'?/u;

/** Conditions with a parameter that Postgres cannot type by itself; `?` marks a parameter. */
const UNTYPEABLE: readonly string[] = [
  '? IS NULL',
  '? IS NOT NULL',
  'count(?) > 0',
  "concat(max(note), ?) <> ''",
  '? + ? > 0',
  "max(day) + ? > '2020-01-01'",
];

function equalsColumn(name: string): string {
  return `? = (SELECT c_${name} FROM bind_types LIMIT 1)`;
}

const INTERVAL_ADDEND = "age(max(created)) + ? > '1 day'::interval";

/** Conditions whose parameters Postgres can type. */
const TYPEABLE: readonly string[] = [
  ...['date', 'uuid', 'inet', 'interval', 'enum', 'int4_array'].map(equalsColumn),
  'make_date(?, ?, ?) > max(day)',
  INTERVAL_ADDEND,
  `${equalsColumn('date')} AND ${equalsColumn('uuid')}`,
];

/** Addends whose stand-ins differ: a number, a NULL or an interval suits some of them only. */
const ADDENDS: readonly string[] = [
  '? + ? > 0',
  '? - ? > 0',
  "max(day) + ? > '2020-01-01'",
  INTERVAL_ADDEND,
  `count(*) > (SELECT count(*) FROM (SELECT count(*) OVER (ORDER BY age(created) RANGE BETWEEN ? PRECEDING AND CURRENT ROW)
    FROM bind_shapes) AS totals)`,
];

/** Pairs and triples of `ADDENDS`, without those that hold both pairs of parameters, which take the same stand-ins. */
function addendGroups(): string[][] {
  const groups = ADDENDS.reduce<string[][]>(
    (subsets, addend) => subsets.flatMap((subset) => [subset, [...subset, addend]]),
    [[]]
  );
  return groups.filter(
    (group) =>
      (group.length === 2 || group.length === 3) && !(group.includes('? + ? > 0') && group.includes('? - ? > 0'))
  );
}

function numbered(condition: string): string {
  let count = 0;
  return condition.replaceAll('?', () => {
    count += 1;
    return `$${count}`;
  });
}

function beside(part: string, companion: string): Position {
  return {
    label: `${part} beside ${companion}`,
    query: `SELECT count(*) FROM bind_shapes HAVING ${numbered(`${part} AND ${companion}`)}`,
  };
}

function mixedPositions(): Position[] {
  const single = UNTYPEABLE.flatMap((part) => TYPEABLE.map((companion) => beside(part, companion)));
  const addends = addendGroups().flatMap((group) =>
    TYPEABLE.map((companion) => ({
      ...beside(group.join(' AND '), companion),
      unguessed: true,
    }))
  );
  return [...single, ...addends];
}

/** Writes an expression with `schema` before its functions and `table` before its columns. */
type Spelled = (schema: string, table: string) => string;

/** Expressions Postgres matches by parameter number when a query repeats one; `?` marks a parameter. */
const REPEATED: readonly Spelled[] = [
  (schema, table) => `${schema}to_char(${table}created, ?)`,
  (schema, table) => `${schema}date_trunc('day', ${schema}age(${table}created) + ?)`,
  (schema, table) => `${schema}round(${table}n, ?)::${schema}text`,
];

/** The FROM item of a query, and the qualifier its columns can take there. */
const COLUMN_SPELLINGS: readonly (readonly [string, string])[] = [
  ['bind_shapes', ''],
  ['bind_shapes AS s', 's.'],
  ['bind_shapes', 'bind_shapes.'],
  ['public.bind_shapes', 'public.bind_shapes.'],
  ['bind_shapes', 'public.bind_shapes.'],
  ['(bind_shapes JOIN bind_types ON true) AS j', 'j.'],
  ['bind_shapes JOIN (SELECT created, n FROM bind_shapes) AS d USING (created, n) AS s', 's.'],
];

const FUNCTION_SPELLINGS: readonly string[] = ['', 'pg_catalog.'];

/** One expression of `REPEATED` as a query writes it first and as it writes its copy, over the FROM both can name. */
interface Copies {
  readonly from: string;
  readonly qualifier: string;
  readonly first: string;
  readonly copy: string;
}

function spelledCopies(): Copies[] {
  return REPEATED.flatMap((spelled) =>
    COLUMN_SPELLINGS.flatMap(([from, qualifier]) =>
      FUNCTION_SPELLINGS.map((schema) => ({
        from,
        qualifier,
        first: spelled('', ''),
        copy: spelled(schema, qualifier),
      }))
    )
  );
}

/** Queries that write an expression twice. `having` and `where` take another condition, or nothing. */
function repeatingQueries({ from, first, copy }: Copies, having: string, where: string): string[] {
  const grouped = having && ` HAVING ${having}`;
  const and = having && ` AND ${having}`;
  const filtered = where && ` WHERE ${where}`;
  return [
    `SELECT ${first} FROM ${from} GROUP BY ${copy}${grouped}`,
    `SELECT count(*) FROM ${from} GROUP BY ${first} HAVING ${copy} IS NOT NULL${and}`,
    `SELECT count(*) FROM ${from} GROUP BY ${first}${grouped} ORDER BY ${copy}`,
    `SELECT ${first} FROM ${from} GROUP BY 1 HAVING ${copy} IS NOT NULL${and}`,
    `SELECT ${first} AS k FROM ${from} GROUP BY k HAVING ${copy} IS NOT NULL${and}`,
    `SELECT ${first} FROM ${from} GROUP BY ROLLUP (${copy})${grouped}`,
    `SELECT ${first} FROM ${from} GROUP BY (note, ${copy})${grouped}`,
    `SELECT DISTINCT ${first} FROM ${from}${filtered} ORDER BY ${copy}`,
    `SELECT DISTINCT ON (${first}) note FROM ${from}${filtered} ORDER BY ${copy}`,
    `SELECT ${first}, count(*) OVER (ORDER BY ${copy}) FROM ${from} GROUP BY 1${grouped}`,
  ];
}

/** Queries that write the copy in a subquery, which Postgres accepts from 19. */
function subqueryCopies({ from, qualifier, first, copy }: Copies): string[] {
  // A bare column of the copy is the outer one only when the subquery reads a table without it.
  const inner = qualifier ? 'bind_shapes AS i' : 'bind_types';
  const grouped = `SELECT count(*) FROM ${from} GROUP BY ${first} HAVING EXISTS`;
  return [
    `SELECT (SELECT ${copy}) FROM ${from} GROUP BY ${first}`,
    `${grouped} (SELECT 1 FROM ${inner} WHERE ${copy} IS NOT NULL)`,
    `${grouped} (SELECT 1 FROM (SELECT c_text, lower(c_text), 1, 2::text FROM bind_types) AS d WHERE ${copy} IS NOT NULL)`,
    `WITH c AS (SELECT 1 AS x) ${grouped} (SELECT 1 FROM c WHERE ${copy} IS NOT NULL)`,
  ];
}

/** A repeated subquery copied into deeper ones, which Postgres accepts from 19. */
const NESTED_COPY = '(SELECT max(c_text) FROM bind_types WHERE length(c_text) > round(n, ?))';

/** Aggregates whose ORDER BY has to repeat an argument of theirs, parameter numbers included. */
const DISTINCT_AGGREGATES: readonly string[] = [
  'string_agg(DISTINCT to_char(created, ?), ? ORDER BY to_char(created, ?))',
  'array_agg(DISTINCT age(created) + ? ORDER BY age(created) + ?)',
];

function repeatedPositions(major: number): Position[] {
  const typeable = [
    ...spelledCopies().flatMap((copies) => [
      ...repeatingQueries(copies, '', ''),
      ...(major >= 19 ? subqueryCopies(copies) : []),
    ]),
    ...(major >= 19 ? [`SELECT (SELECT ${NESTED_COPY}) FROM bind_shapes GROUP BY ${NESTED_COPY}`] : []),
    ...DISTINCT_AGGREGATES.map((aggregate) => `SELECT ${aggregate} FROM bind_shapes`),
  ];
  const mixed = spelledCopies().flatMap((copies) =>
    repeatingQueries(
      copies,
      `count(?) > 0 AND ${equalsColumn('date')}`,
      `concat(note, ?) <> '' AND ${equalsColumn('date')}`
    )
  );
  return [
    ...typeable.map((query) => ({ label: query, query: numbered(query), inferred: true })),
    ...mixed.map((query) => ({ label: query, query: numbered(query) })),
  ];
}

/** The positions both access modes allow. */
function readPositions(major: number): Position[] {
  const subqueries = TYPES.filter(([name]) => !UNCOMPARABLE.has(name)).flatMap(([name]) =>
    (UNORDERED.has(name) ? ['='] : ['=', '<']).map((operator) => ({
      label: `${name} ${operator} subquery`,
      query: `SELECT 1 FROM bind_types WHERE $1 ${operator} (SELECT c_${name} FROM bind_types LIMIT 1)`,
    }))
  );
  const shapes = SHAPES.map((condition) => ({
    label: `shape ${condition}`,
    query: `SELECT 1 FROM bind_shapes WHERE ${condition}`,
  }));
  return [...subqueries, ...shapes, ...mixedPositions(), ...repeatedPositions(major)];
}

/** Functions off the allowlist and writes, which restricted mode refuses. */
function unrestrictedPositions(): Position[] {
  return TYPES.flatMap(([name]) => [
    { label: `${name} function argument`, query: `SELECT f_${name}($1)` },
    { label: `${name} insert`, query: `INSERT INTO bind_types (c_${name}) VALUES ($1)` },
    { label: `${name} update`, query: `UPDATE bind_types SET c_${name} = $1` },
    ...(UNCOMPARABLE.has(name)
      ? []
      : [{ label: `${name} delete`, query: `DELETE FROM bind_types WHERE c_${name} = $1` }]),
  ]);
}

async function explainFailures(mode: string, driver: SqlExecutor, positions: readonly Position[]): Promise<string[]> {
  const bind = bindParams(driver);
  const failures: string[] = [];
  for (const { label, query, inferred, unguessed } of positions) {
    try {
      const bound = await bind.replaceParameters(query);
      await queryRows(driver, `EXPLAIN ${bound}`);
      // Two copies with guessed values pass EXPLAIN, because the guesses are equal.
      if (
        (inferred && bound.split('::"pg_catalog".').length !== query.split('$').length) ||
        (unguessed && GUESSED_NUMBER.test(bound.replace(DAY_ADDEND_GUESS, '')))
      ) {
        failures.push(`${mode} ${label}: guessed a value in ${bound}`);
      }
    } catch (error) {
      failures.push(`${mode} ${label}: ${errorMessage(error)}`);
    }
  }
  return failures;
}

const DROP = `DROP TABLE IF EXISTS bind_types, bind_shapes;
  ${TYPES.map(([name]) => `DROP FUNCTION IF EXISTS f_${name};`).join('\n')}
  DROP DOMAIN IF EXISTS bind_quantity;
  DROP DOMAIN IF EXISTS bind_amount;
  DROP TYPE IF EXISTS bind_mood, public.line`;

describeWithPostgres('binding parameters', ({ connectionString, major }) => {
  let sqlDriver: SqlDriver;

  beforeAll(async () => {
    sqlDriver = new SqlDriver({ engineUrl: connectionString() });
    await queryRows(
      sqlDriver,
      `${DROP};
       CREATE TYPE bind_mood AS ENUM ('happy', 'sad');
       CREATE TYPE public.line AS ENUM ('dashed', 'solid');
       CREATE DOMAIN bind_amount AS integer CHECK (VALUE >= 0);
       CREATE DOMAIN bind_quantity AS bind_amount;
       CREATE TABLE bind_types (${TYPES.map(([name, type]) => `c_${name} ${type}`).join(', ')});
       CREATE TABLE bind_shapes (note text, n numeric, created timestamp, day date, doc jsonb);
       INSERT INTO bind_shapes SELECT 'a', i, now(), now(), '{}' FROM generate_series(1, 100) AS i;
       ANALYZE bind_shapes;
       ${TYPES.map(([name, type]) => `CREATE FUNCTION f_${name}(x ${type}) RETURNS ${type} LANGUAGE sql AS 'SELECT $1';`).join('\n')}`
    );
  });

  afterAll(async () => {
    await queryRows(sqlDriver, DROP);
    await sqlDriver.conn?.close();
  });

  test('EXPLAIN accepts the bound query for every type and position, unrestricted and restricted', async () => {
    const failures = [
      ...(await explainFailures('unrestricted', sqlDriver, [...readPositions(major), ...unrestrictedPositions()])),
      ...(await explainFailures('restricted', restrictedDriver(sqlDriver), readPositions(major))),
    ];

    expect(failures).toEqual([]);
  });
});
