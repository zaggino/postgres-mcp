import { afterAll, beforeAll, expect, test } from 'vitest';

import { errorMessage } from '../../src/errors.ts';
import { DatabaseTuningAdvisor } from '../../src/index/dta-calc.ts';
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
  /** Text the bound query has to hold, which only the statistics of the compared column give. */
  readonly holds?: string;
}

/** A guessed number as bound, bare or quoted and without a cast; `44` inside a column's value does not count. */
const GUESSED_NUMBER = /(?<![\d{-])'?44'?(?![\d}:'-])/u;

/** Postgres cannot type a parameter beside a date, so these are the only guesses a mixed position may hold. */
const DAY_ADDEND_GUESS = /(?:max\(day\)|current_date) [+-] '?44'?|'?44'? \+ max\(day\)/gu;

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
  "? + max(day) > '2020-01-01'",
  "max(day) - ? > '2020-01-01'",
  // Postgres refuses a NULL here at the literal, not at the operator.
  "current_date - ? > '2020-01-01'",
  'count(*) + ? > 0',
  INTERVAL_ADDEND,
  `count(*) > (SELECT count(*) FROM (SELECT count(*) OVER (ORDER BY age(created) RANGE BETWEEN ? PRECEDING AND CURRENT ROW)
    FROM bind_shapes) AS totals)`,
];

/** Groups of two to four of `ADDENDS`, without those that hold both pairs of parameters, which take the same stand-ins. */
function addendGroups(): string[][] {
  const groups = ADDENDS.reduce<string[][]>(
    (subsets, addend) => subsets.flatMap((subset) => [subset, [...subset, addend]]),
    [[]]
  );
  return groups.filter(
    (group) => group.length >= 2 && group.length <= 4 && !(group.includes('? + ? > 0') && group.includes('? - ? > 0'))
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
  const addends = addendGroups().flatMap((group, index) =>
    // Every pair stands beside every companion. The many larger groups take one each, in turn, to keep the test short.
    (group.length === 2 ? TYPEABLE : TYPEABLE.slice(index % TYPEABLE.length).slice(0, 1)).map((companion) => ({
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

/** FROM items of a subquery that leave it unclear whether a column of the copy is an outer one. */
const UNCLEAR_ITEMS: readonly string[] = [
  '(SELECT * FROM bind_types) AS d',
  'generate_series(1, 2)',
  'bind_types AS b(x)',
  '(SELECT CASE WHEN true THEN 1 END) AS d',
];

/**
 * A copy of an outer expression in a subquery that reads `item`, which shares its number only if Postgres is asked
 * whether it can.
 */
function unclearCopy(first: string, item: string, copy = first): string {
  return `SELECT count(*) FROM bind_shapes AS s GROUP BY ${first} HAVING EXISTS (SELECT 1 FROM ${item} WHERE ${copy} IS NOT NULL)`;
}

function unclearCopies(): string[] {
  return [
    ...REPEATED.flatMap((spelled) => [
      ...UNCLEAR_ITEMS.map((item) => unclearCopy(spelled('', ''), item)),
      unclearCopy(spelled('', ''), '(bind_shapes AS s JOIN bind_types ON true) AS j', spelled('', 's.')),
    ]),
    unclearCopy('length(s::text) + ?', 'bind_types'),
  ];
}

/** The same over recursive CTEs with SEARCH and CYCLE, clauses that restricted mode refuses. */
function recursiveCopies(): Position[] {
  const rows = 'WITH RECURSIVE r AS (SELECT 1 AS x UNION ALL SELECT x + 1 FROM r WHERE x < 2)';
  return ['SEARCH DEPTH FIRST BY x SET ordering', 'CYCLE x SET looped USING path'].flatMap((clause) =>
    REPEATED.map((spelled) => {
      const query = `${rows} ${clause} ${unclearCopy(spelled('', ''), 'r')}`;
      return { label: query, query: numbered(query), inferred: true };
    })
  );
}

function repeatedPositions(major: number): Position[] {
  const typeable = [
    ...spelledCopies().flatMap((copies) => [
      ...repeatingQueries(copies, '', ''),
      ...(major >= 19 ? subqueryCopies(copies) : []),
    ]),
    ...(major >= 19 ? [`SELECT (SELECT ${NESTED_COPY}) FROM bind_shapes GROUP BY ${NESTED_COPY}`] : []),
    ...(major >= 19 ? unclearCopies() : []),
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

/** Functions off the allowlist, writes and CTE clauses, which restricted mode refuses. */
function unrestrictedPositions(major: number): Position[] {
  const writes = TYPES.flatMap(([name]) => [
    { label: `${name} function argument`, query: `SELECT f_${name}($1)` },
    { label: `${name} insert`, query: `INSERT INTO bind_types (c_${name}) VALUES ($1)` },
    { label: `${name} update`, query: `UPDATE bind_types SET c_${name} = $1` },
    ...(UNCOMPARABLE.has(name)
      ? []
      : [{ label: `${name} delete`, query: `DELETE FROM bind_types WHERE c_${name} = $1` }]),
  ]);
  return [...writes, ...(major >= 19 ? recursiveCopies() : [])];
}

/** A write to `bind_target`, over the text that declares the target and the name the target then has. */
interface Write {
  readonly form: string;
  readonly statement: (target: string, name: string, condition: string) => string;
  /** The status column of the source table, as the condition can name it. */
  readonly source?: string;
  /** Set when Postgres refuses a column without a qualifier. */
  readonly qualifiedOnly?: boolean;
}

const UPDATE_SET = "SET status = 'x'";

const WRITES: readonly Write[] = [
  { form: 'update', statement: (target, _name, condition) => `UPDATE ${target} ${UPDATE_SET} WHERE ${condition}` },
  {
    form: 'update from',
    statement: (target, name, condition) =>
      `UPDATE ${target} ${UPDATE_SET} FROM bind_source AS s WHERE s.id = ${name}.id AND ${condition}`,
    source: 's.status',
  },
  {
    form: 'update from a join',
    statement: (target, name, condition) =>
      `UPDATE ${target} ${UPDATE_SET} FROM bind_source AS s JOIN bind_source AS u ON u.id = s.id
       WHERE s.id = ${name}.id AND ${condition}`,
    source: 's.status',
  },
  { form: 'delete', statement: (target, _name, condition) => `DELETE FROM ${target} WHERE ${condition}` },
  {
    form: 'delete using',
    statement: (target, name, condition) =>
      `DELETE FROM ${target} USING bind_source AS s WHERE s.id = ${name}.id AND ${condition}`,
    source: 's.status',
  },
  {
    form: 'merge on',
    statement: (target, name, condition) =>
      `MERGE INTO ${target} USING bind_source AS s ON s.id = ${name}.id AND ${condition} WHEN MATCHED THEN DELETE`,
    source: 's.status',
  },
  {
    form: 'merge when',
    statement: (target, name, condition) =>
      `MERGE INTO ${target} USING bind_source AS s ON s.id = ${name}.id WHEN MATCHED AND ${condition} THEN DELETE`,
    source: 's.status',
  },
  {
    // `excluded` has the columns of the target, so a bare one is ambiguous.
    form: 'on conflict',
    qualifiedOnly: true,
    statement: (target, _name, condition) =>
      `INSERT INTO ${target} (id) VALUES (1) ON CONFLICT (id) DO UPDATE ${UPDATE_SET} WHERE ${condition}`,
  },
  {
    form: 'update after with',
    statement: (target, name, condition) =>
      `WITH c AS (SELECT id, status FROM bind_source) UPDATE ${target} ${UPDATE_SET} FROM c
       WHERE c.id = ${name}.id AND ${condition}`,
    source: 'c.status',
  },
  {
    form: 'delete after with',
    statement: (target, name, condition) =>
      `WITH c AS (SELECT id, status FROM bind_source) DELETE FROM ${target} USING c
       WHERE c.id = ${name}.id AND ${condition}`,
    source: 'c.status',
  },
  {
    form: 'update in a cte',
    statement: (target, _name, condition) =>
      `WITH w AS (UPDATE ${target} ${UPDATE_SET} WHERE ${condition} RETURNING 1) SELECT count(*) FROM w`,
  },
  {
    form: 'delete in a cte',
    statement: (target, _name, condition) =>
      `WITH w AS (DELETE FROM ${target} WHERE ${condition} RETURNING 1) SELECT count(*) FROM w`,
  },
];

/**
 * The text that declares the target, its name in the statement, and the ways to write its columns there. Postgres
 * refuses the table name of an aliased target. `target_state` is a column only the target has.
 */
const TARGETS: readonly (readonly [string, string, readonly string[]])[] = [
  ['bind_target', 'bind_target', ['target_state', 'bind_target.status', 'public.bind_target.status']],
  ['public.bind_target', 'bind_target', ['target_state', 'bind_target.status', 'public.bind_target.status']],
  ['bind_target AS t', 't', ['target_state', 't.status']],
];

/** Conditions of writes that compare a column of the target or of the source with a parameter. */
function writePositions(): Position[] {
  return WRITES.flatMap(({ form, statement, source, qualifiedOnly }) =>
    TARGETS.flatMap(([target, name, columns]) => {
      const spelled = qualifiedOnly ? columns.filter((column) => column.includes('.')) : columns;
      const compared = spelled.flatMap((column) => {
        const holds = `'target_${column.split('.').at(-1)?.replace('target_', '')}_`;
        return [
          { condition: `${column} = $1`, holds },
          { condition: `EXISTS (SELECT 1 FROM bind_source AS x WHERE x.id = 1 AND ${column} = $1)`, holds },
        ];
      });
      if (source) {
        compared.push({ condition: `${source} = $1`, holds: "'source_status_" });
      }
      return compared.map(({ condition, holds }) => {
        const query = statement(target, name, condition);
        return { label: `${form}: ${query}`, query, holds };
      });
    })
  );
}

const ARRAY_SELECT = 'SELECT tags || $1 FROM bind_target';

/** Parameters whose type neither a cast nor the column beside them gives, wherever a statement has one. */
const INFERRED_BESIDE_A_COLUMN: readonly string[] = [
  ARRAY_SELECT,
  "DELETE FROM bind_target WHERE tags || $1 = '{}'",
  'INSERT INTO bind_target (id, tags) SELECT id, tags || $1 FROM bind_source',
  'UPDATE bind_target SET tags = tags || $1, price = price + $2',
  'DELETE FROM bind_target RETURNING tags || $1',
  'INSERT INTO bind_target (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET tags = bind_target.tags || $1',
  `MERGE INTO bind_target AS t USING bind_source AS s ON s.id = t.id
   WHEN MATCHED THEN UPDATE SET tags = t.tags || $1 WHEN NOT MATCHED THEN INSERT (id, status) VALUES (s.id, $2)`,
];

function inferredPositions(queries: readonly string[]): Position[] {
  return queries.map((query) => ({ label: query, query, inferred: true }));
}

async function explainFailures(mode: string, driver: SqlExecutor, positions: readonly Position[]): Promise<string[]> {
  const bind = bindParams(driver);
  const failures: string[] = [];
  for (const { label, query, inferred, unguessed, holds } of positions) {
    try {
      const bound = await bind.replaceParameters(query);
      await queryRows(driver, `EXPLAIN ${bound}`);
      // Two copies with guessed values pass EXPLAIN, because the guesses are equal.
      if (
        (inferred && bound.split('::"pg_catalog".').length !== query.split('$').length) ||
        (unguessed && GUESSED_NUMBER.test(bound.replaceAll(DAY_ADDEND_GUESS, '')))
      ) {
        failures.push(`${mode} ${label}: guessed a value in ${bound}`);
      }
      if (holds !== undefined && !bound.includes(holds)) {
        failures.push(`${mode} ${label}: no value of the compared column in ${bound}`);
      }
    } catch (error) {
      failures.push(`${mode} ${label}: ${errorMessage(error)}`);
    }
  }
  return failures;
}

/** A table whose text values name the table and the column, each repeated often enough to be a common value. */
function writeTable(table: 'target' | 'source'): string {
  return `CREATE TABLE bind_${table} (id int PRIMARY KEY, status text, ${table}_state text, tags text[], price money);
    INSERT INTO bind_${table} SELECT i, '${table}_status_' || (i % 2), '${table}_state_' || (i % 2)
      FROM generate_series(1, 100) AS i;
    ANALYZE bind_${table};`;
}

const DROP = `DROP TABLE IF EXISTS bind_types, bind_shapes, bind_target, bind_source;
  ${TYPES.map(([name]) => `DROP FUNCTION IF EXISTS f_${name};`).join('\n')}
  DROP DOMAIN IF EXISTS bind_quantity;
  DROP DOMAIN IF EXISTS bind_amount;
  DROP TYPE IF EXISTS bind_mood, public.line`;

describeWithPostgres('binding parameters', ({ connectionString, major }) => {
  let sqlDriver: SqlDriver;

  beforeAll(async () => {
    sqlDriver = new SqlDriver({ engineUrl: connectionString() });
    await queryRows(sqlDriver, 'CREATE EXTENSION IF NOT EXISTS hypopg');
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
       ${writeTable('target')}
       ${writeTable('source')}
       ${TYPES.map(([name, type]) => `CREATE FUNCTION f_${name}(x ${type}) RETURNS ${type} LANGUAGE sql AS 'SELECT $1';`).join('\n')}`
    );
  });

  afterAll(async () => {
    await queryRows(sqlDriver, DROP);
    await sqlDriver.conn?.close();
  });

  test('EXPLAIN accepts the bound query for every type and position, unrestricted and restricted', async () => {
    const failures = [
      ...(await explainFailures('unrestricted', sqlDriver, [...readPositions(major), ...unrestrictedPositions(major)])),
      ...(await explainFailures('restricted', restrictedDriver(sqlDriver), readPositions(major))),
    ];

    expect(failures).toEqual([]);
  });

  // Restricted mode refuses every write.
  test('binds a value of the compared column in the conditions of a write', async () => {
    const bySource = `MERGE INTO bind_target USING bind_source AS s ON s.id = bind_target.id
      WHEN NOT MATCHED BY SOURCE AND status = $1 THEN DELETE`;
    const positions = [
      ...writePositions(),
      // PostgreSQL 17 added BY SOURCE, whose condition reads only the target.
      ...(major >= 17 ? [{ label: bySource, query: bySource, holds: "'target_status_" }] : []),
    ];

    await expect(explainFailures('unrestricted', sqlDriver, positions)).resolves.toEqual([]);
  });

  test('binds an operand Postgres accepts beside a column of every type', async () => {
    const operands = TYPES.flatMap(([name]) =>
      ['+', '-', '*', '/', '||'].flatMap((operator) => [`c_${name} ${operator} $1`, `$1 ${operator} c_${name}`])
    ).map((operand) => ({ label: operand, query: `SELECT ${operand} FROM bind_types` }));
    const typeable: Position[] = [];
    for (const position of operands) {
      // Postgres has no such operator for many of the types.
      const known = await sqlDriver.parameterTypes(position.query).then(
        () => true,
        () => false
      );
      // Beside text on its right, `-` removes a key from a jsonb document, which the binder takes for a text.
      if (known && !/^\$1 - c_(?:text|varchar|bpchar|name|char_1|varchar_2|text_array)$/u.test(position.label)) {
        typeable.push(position);
      }
    }

    expect(typeable.length).toBeGreaterThan(TYPES.length);
    await expect(explainFailures('unrestricted', sqlDriver, typeable)).resolves.toEqual([]);
  });

  test('binds an operand of the type Postgres infers beside a column in every statement', async () => {
    const failures = [
      ...(await explainFailures('unrestricted', sqlDriver, inferredPositions(INFERRED_BESIDE_A_COLUMN))),
      ...(await explainFailures('restricted', restrictedDriver(sqlDriver), inferredPositions([ARRAY_SELECT]))),
    ];

    expect(failures).toEqual([]);
  });

  test('recommends an index for bound parameters of several column types, unrestricted and restricted', async () => {
    await queryRows(
      sqlDriver,
      `DROP MATERIALIZED VIEW IF EXISTS dta_bind_view;
       DROP TABLE IF EXISTS dta_bind;
       DROP TABLE IF EXISTS dta_bind_notes;
       DROP TYPE IF EXISTS dta_mood;
       CREATE TYPE dta_mood AS ENUM ('happy', 'sad', 'calm');
       CREATE TABLE dta_bind (
         id serial, int_col integer, uuid_col uuid, enum_col dta_mood, note text,
         created timestamp, day date, span interval, doc jsonb, int_array integer[], moods dta_mood[], ip inet
       );
       INSERT INTO dta_bind (int_col, uuid_col, enum_col, note, created, day, span, doc, int_array, moods, ip)
         SELECT i % 1000, gen_random_uuid(), (ARRAY['happy', 'sad', 'calm'])[1 + i % 3]::dta_mood, 'note ' || i,
           timestamp '2024-01-01' + i * interval '1 minute', date '2024-01-01' + i % 365, i * interval '1 second', jsonb_build_object('n', i), ARRAY[i % 10], ARRAY['calm']::dta_mood[],
           '10.0.0.0'::inet + i
         FROM generate_series(1, 10000) AS i;
       CREATE TABLE dta_bind_notes (id serial, text_col text, uuid_col uuid) WITH (autovacuum_enabled = false);
       INSERT INTO dta_bind_notes (text_col, uuid_col)
         SELECT 'text ' || i, gen_random_uuid() FROM generate_series(1, 1000) AS i;
       CREATE MATERIALIZED VIEW dta_bind_view AS SELECT id, uuid_col FROM dta_bind;
       ANALYZE dta_bind`
    );
    try {
      const workload = [
        'SELECT note FROM dta_bind WHERE int_col IN ($1, $2)',
        'SELECT note FROM dta_bind WHERE uuid_col = $1',
        'SELECT note FROM dta_bind WHERE enum_col = $1',
        'SELECT note FROM dta_bind WHERE enum_col = ANY($1)',
        'SELECT note FROM dta_bind WHERE int_col = ANY($1)',
        'SELECT note FROM dta_bind WHERE int_col = ANY(ARRAY[$1, $2])',
      ];
      const queries = [
        ...workload,
        'SELECT id FROM dta_bind_notes WHERE text_col = $1',
        'SELECT id FROM dta_bind_notes WHERE uuid_col = $1',
        'SELECT id FROM dta_bind_view WHERE uuid_col = $1',
        'SELECT note FROM dta_bind WHERE $1 IN (SELECT int_col FROM dta_bind)',
        'SELECT sum(CASE WHEN int_col = $1 THEN $2 ELSE $3 END) FROM dta_bind',
        'SELECT s.created FROM (SELECT created FROM dta_bind) AS s WHERE s.created = $1',
        "SELECT note FROM dta_bind WHERE span * $1 > interval '1 day'",
        'SELECT note FROM dta_bind WHERE doc @> $1',
        'SELECT b.note FROM dta_bind AS b LEFT JOIN LATERAL (SELECT n.id FROM dta_bind_notes AS n WHERE n.id = b.id) AS x ON $1',
        'SELECT note FROM dta_bind WHERE int_array @> ARRAY[$1]',
        'SELECT note FROM dta_bind WHERE moods @> ARRAY[$1]',
        'SELECT note FROM dta_bind WHERE created::date = $1',
        'SELECT note FROM dta_bind WHERE created >= $1 AND created < $1 + interval $2',
        'SELECT note FROM dta_bind WHERE created > now() - $1',
        'SELECT note FROM dta_bind WHERE $1 - created < interval $2',
        'SELECT note FROM dta_bind WHERE now() - created > $1::interval',
        "SELECT note FROM dta_bind WHERE $1 - now() < interval '1 day'",
        'SELECT avg(int_col) OVER (ORDER BY created ROWS BETWEEN $1 PRECEDING AND CURRENT ROW) FROM dta_bind',
        'SELECT note FROM dta_bind WHERE int_array = ARRAY[$1, $2]',
        'SELECT note FROM dta_bind WHERE GREATEST(int_col - $1, $2) > 0',
        'SELECT note FROM dta_bind WHERE int_col IN (VALUES ($1))',
        'SELECT note FROM dta_bind WHERE created > now() - make_interval(days => $1)',
        'SELECT note FROM dta_bind WHERE int_array[$1] = 1',
        'SELECT note FROM dta_bind WHERE (int_col & $1) = 0',
        'SELECT note FROM dta_bind WHERE created <@ $1::tsrange',
        'SELECT note FROM dta_bind WHERE created BETWEEN timestamp $1 AND timestamp $2',
        'SELECT note FROM dta_bind WHERE int_col IN (SELECT id FROM dta_bind_notes UNION SELECT $1)',
        'SELECT int_col FROM dta_bind GROUP BY int_col HAVING max(created) > $1',
        "SELECT note FROM dta_bind WHERE date_trunc('day', created) = $1",
        'SELECT count(*) OVER (ORDER BY day RANGE BETWEEN $1 PRECEDING AND CURRENT ROW) FROM dta_bind',
        'SELECT count(*) OVER (ORDER BY created::date RANGE BETWEEN $1 PRECEDING AND CURRENT ROW) FROM dta_bind',
        'SELECT note FROM dta_bind WHERE created <@ tsrange $1',
        'SELECT id FROM dta_bind WHERE note = greatest($1, $2)',
        'SELECT id FROM dta_bind WHERE note = CASE WHEN int_col = $1 THEN $2 ELSE $3 END',
        'SELECT note FROM dta_bind WHERE created AT TIME ZONE $1 > $2',
        'SELECT note FROM dta_bind WHERE coalesce(created, now()) > $1',
        "SELECT note FROM dta_bind WHERE created + interval '1 day' > $1",
        'SELECT id FROM dta_bind WHERE note = $1::int::text',
        'SELECT 1 FROM (SELECT count(*) AS type_count FROM dta_bind GROUP BY int_col) s WHERE type_count > $1',
        "SELECT 1 FROM (SELECT created + interval '1 day' AS due_date FROM dta_bind) s WHERE due_date BETWEEN $1 AND $2",
        'SELECT count(*) OVER (ORDER BY int_col RANGE $1 PRECEDING) FROM dta_bind',
        'SELECT 1 FROM (SELECT max(created) AS last_seen FROM dta_bind GROUP BY int_col) s WHERE last_seen < $1',
        'WITH d AS (SELECT date_trunc($1, created) AS bucket FROM dta_bind GROUP BY 1) SELECT 1 FROM d WHERE bucket >= $2',
        'SELECT note FROM dta_bind WHERE created >= date_trunc($1, now())',
        'SELECT note FROM dta_bind WHERE date_part($1, created) = $2',
        'SELECT id FROM dta_bind WHERE note = $1 COLLATE "C"',
        'SELECT note FROM dta_bind WHERE int_col = ANY($1::bigint[])',
        'SELECT note FROM dta_bind WHERE int_col = ANY(ARRAY[$1, $2]::bigint[])',
        'SELECT note FROM dta_bind WHERE created AT TIME ZONE $1 > now()',
        "SELECT note FROM dta_bind WHERE created - $1 < interval '1 day'",
        'SELECT note FROM dta_bind WHERE created <@ $1',
        'SELECT note FROM dta_bind WHERE ip << $1',
        'SELECT note FROM dta_bind WHERE ip <<= $1',
        'SELECT note FROM dta_bind WHERE (note IS NULL) = $1',
        'SELECT note FROM dta_bind WHERE note::varchar = $1',
        'SELECT note FROM dta_bind WHERE nullif(created, now()::timestamp) > $1',
        'SELECT note FROM dta_bind WHERE $1 = ANY(moods)',
        'SELECT j.note FROM (dta_bind JOIN dta_bind_notes ON true) AS j WHERE j.int_col = $1',
        'SELECT note FROM dta_bind WHERE public.dta_bind.int_col = $1',
        'SELECT x.id FROM dta_bind JOIN dta_bind_notes USING (id) AS x WHERE x.id = $1',
      ];

      for (const driver of [sqlDriver, restrictedDriver(sqlDriver)]) {
        const bind = bindParams(driver);
        for (const query of queries) {
          const bound = await bind.replaceParameters(query);
          // oxlint-disable-next-line vitest/valid-expect -- the message names the failing query
          await expect(queryRows(driver, `EXPLAIN ${bound}`), query).resolves.not.toHaveLength(0);
        }

        await queryRows(sqlDriver, 'SELECT hypopg_reset()');
        const dta = new DatabaseTuningAdvisor(driver, { budgetMb: 100, maxRuntimeSeconds: 120, maxIndexWidth: 3 });
        const session = await dta.analyzeWorkload({ queryList: workload, minCalls: 1, minAvgTimeMs: 0 });

        expect(session.recommendations.map((rec) => [rec.index.table, rec.index.columns[0]])).toContainEqual([
          'dta_bind',
          'int_col',
        ]);
      }
    } finally {
      await queryRows(
        sqlDriver,
        `DROP MATERIALIZED VIEW IF EXISTS dta_bind_view;
         DROP TABLE IF EXISTS dta_bind;
         DROP TABLE IF EXISTS dta_bind_notes;
         DROP TYPE IF EXISTS dta_mood`
      );
    }
  });

  test('binds a value Postgres accepts for a never-analyzed column of each type, unrestricted and restricted', async () => {
    const types = [
      'uuid json jsonb tsquery inet cidr money bytea oid macaddr macaddr8 bit varbit',
      'int4range int8range numrange daterange tsrange tstzrange',
      'int4multirange int8multirange nummultirange datemultirange tsmultirange tstzmultirange',
    ].flatMap((line) => line.split(' '));
    await queryRows(
      sqlDriver,
      `DROP TABLE IF EXISTS dta_types;
       CREATE TABLE dta_types (${types.map((type) => `c_${type} ${type}`).join(', ')}) WITH (autovacuum_enabled = false)`
    );
    try {
      const failures: string[] = [];
      for (const driver of [sqlDriver, restrictedDriver(sqlDriver)]) {
        const bind = bindParams(driver);
        for (const type of types) {
          // json has no `=` operator, so its text is compared.
          const column = type === 'json' ? 'c_json::text' : `c_${type}`;
          try {
            const bound = await bind.replaceParameters(`SELECT 1 FROM dta_types WHERE ${column} = $1`);
            await queryRows(driver, `EXPLAIN ${bound}`);
          } catch (error) {
            failures.push(`${type}: ${errorMessage(error)}`);
          }
        }
      }

      expect(failures).toEqual([]);
    } finally {
      await queryRows(sqlDriver, 'DROP TABLE IF EXISTS dta_types');
    }
  });

  test('binds values of the table with the cast of the base type, unrestricted and restricted', async () => {
    await queryRows(
      sqlDriver,
      `DROP TABLE IF EXISTS dta_values;
       DROP DOMAIN IF EXISTS dta_quantity;
       DROP DOMAIN IF EXISTS dta_amount;
       DROP TYPE IF EXISTS dta_color;
       CREATE DOMAIN dta_amount AS integer CHECK (VALUE >= 0);
       CREATE DOMAIN dta_quantity AS dta_amount;
       CREATE TYPE dta_color AS ENUM ('red', 'green', 'blue');
       CREATE TABLE dta_values (uuid_col uuid UNIQUE, quantity dta_quantity, color dta_color);
       INSERT INTO dta_values
         SELECT gen_random_uuid(), i % 5, (ARRAY['red', 'green', 'blue'])[1 + i % 3]::dta_color
         FROM generate_series(1, 1000) AS i;
       ANALYZE dta_values`
    );
    try {
      const columns = [
        ['uuid_col', '::"pg_catalog"."uuid"'],
        ['quantity', '::"pg_catalog"."int4"'],
        ['color', ''],
      ] as const;
      for (const driver of [sqlDriver, restrictedDriver(sqlDriver)]) {
        const bind = bindParams(driver);
        for (const [column, cast] of columns) {
          const prefix = `SELECT 1 FROM dta_values WHERE ${column} = `;
          const bound = await bind.replaceParameters(`${prefix}$1`);
          const value = bound.slice(prefix.length);

          expect(value.endsWith(`'${cast}`)).toBe(true);
          await expect(queryRows(sqlDriver, `${bound} LIMIT 1`)).resolves.toHaveLength(1);
          await expect(queryRows(driver, `EXPLAIN ${bound}`)).resolves.not.toHaveLength(0);
        }
      }
    } finally {
      await queryRows(
        sqlDriver,
        `DROP TABLE IF EXISTS dta_values;
         DROP DOMAIN IF EXISTS dta_quantity;
         DROP DOMAIN IF EXISTS dta_amount;
         DROP TYPE IF EXISTS dta_color`
      );
    }
  });
});
