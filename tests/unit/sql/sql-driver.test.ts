import type { Socket } from 'node:net';
import { createServer as createNetServer } from 'node:net';
import { setImmediate } from 'node:timers/promises';

import pg from 'pg';
import { expect, test, vi } from 'vitest';

import { MultipleStatementsError } from '../../../src/sql/one-statement.ts';
import { queryRows } from '../../../src/sql/safe-sql.ts';
import { DISCARD_ALL, HYPOPG_RESET_FUNCTIONS } from '../../../src/sql/session.ts';
import type { PoolLike, Precheck } from '../../../src/sql/sql-driver.ts';
import {
  createPoolFactory,
  DbConnPool,
  CallRefusedError,
  poolConfig,
  QueryCancelledError,
  QueryTimeoutError,
  RestrictedQueryTimeoutError,
  SqlDriver,
} from '../../../src/sql/sql-driver.ts';
import type { FakePoolOptions, QueryHandler } from '../../support/fake-pool.ts';
import { createFakePool, databaseError, noRowsResult, rowsResult } from '../../support/fake-pool.ts';

const TWO_ROWS = [
  { id: 1, name: 'test1' },
  { id: 2, name: 'test2' },
];

function driverFor(handler?: QueryHandler, readOnly = false) {
  const fake = createFakePool(handler);
  const conn = new DbConnPool('postgresql://user:pass@localhost/db', () => fake.pool);
  return { fake, conn, driver: new SqlDriver({ conn, readOnly }) };
}

// Statements issued after the connection probe.
function issued(fake: ReturnType<typeof createFakePool>): string[] {
  return fake.queries.map((q) => q.text).slice(1);
}

/** The stderr lines written while `run` runs. */
async function loggedDuring(run: () => Promise<void>): Promise<unknown[]> {
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    await run();
    return stderr.mock.calls.map(([line]) => line);
  } finally {
    stderr.mockRestore();
  }
}

test('a read-only driver wraps the query in a read-only transaction rolled back afterwards', async () => {
  const { fake, driver } = driverFor(
    ({ text }) => (text === 'SELECT * FROM test' ? [rowsResult(TWO_ROWS)] : [noRowsResult]),
    true
  );

  const result = (await driver.executeResultSet('SELECT * FROM test')).rows;

  expect(issued(fake)).toEqual([
    'SET standard_conforming_strings = on',
    'BEGIN TRANSACTION READ ONLY',
    'SELECT * FROM test',
    'ROLLBACK',
  ]);
  expect(result).toHaveLength(2);
  expect(result[0]?.id).toBe(1);
  expect(result[1]?.name).toBe('test2');
});

test('a driver that is not read-only commits the transaction', async () => {
  const { fake, driver } = driverFor(({ text }) =>
    text.startsWith('UPDATE') ? [rowsResult(TWO_ROWS)] : [noRowsResult]
  );

  const result = await queryRows(driver, "UPDATE test SET name = 'updated'");

  expect(issued(fake)).toEqual(['BEGIN', "UPDATE test SET name = 'updated'", 'COMMIT']);
  expect(result).toEqual(TWO_ROWS);
});

test('a statement Postgres rejects is rolled back and keeps the pool and its connection in use', async () => {
  const { fake, conn, driver } = driverFor(({ text }) => {
    if (text === 'SELEC 1') {
      throw databaseError('syntax error at or near "SELEC"', '42601');
    }
    return [noRowsResult];
  });

  await expect(driver.executeResultSet('SELEC 1')).rejects.toThrow('syntax error');
  await queryRows(driver, 'SELECT 2');

  expect(issued(fake)).toEqual(['BEGIN', 'SELEC 1', 'ROLLBACK', 'BEGIN', 'SELECT 2', 'COMMIT']);
  expect(conn.isValid).toBe(true);
  expect(conn.lastError).toBeNull();
  await expect.poll(() => fake.releases).toEqual([undefined, false, false]);
});

const HYPO_FUNCTIONS = [
  { nspname: 'Hypo Schema', proname: 'hypopg_reset', loaded: true },
  { nspname: 'Hypo Schema', proname: 'hypopg_unhide_all_indexes', loaded: true },
];
const HYPO_CALL = 'SELECT "Hypo Schema"."hypopg_reset"(); SELECT "Hypo Schema"."hypopg_unhide_all_indexes"()';

test('the session is reset on the same connection after a committed call and after a rejected one', async () => {
  const { fake, conn, driver } = driverFor(({ text }) => {
    if (text === 'SELEC 1') {
      throw databaseError('syntax error at or near "SELEC"', '42601');
    }
    return [noRowsResult];
  });

  await driver.executeResultSet('SELECT 2');
  await expect.poll(() => fake.releases).toHaveLength(2);
  await expect(new SqlDriver({ conn, readOnly: true }).executeResultSet('SELEC 1')).rejects.toThrow('syntax error');

  await expect.poll(() => fake.releases).toEqual([undefined, false, false]);
  expect(fake.log.slice(1)).toEqual([
    'BEGIN',
    'SELECT 2',
    'COMMIT',
    DISCARD_ALL,
    HYPOPG_RESET_FUNCTIONS,
    'SET standard_conforming_strings = on',
    'BEGIN TRANSACTION READ ONLY',
    'SELEC 1',
    'ROLLBACK',
    DISCARD_ALL,
  ]);
});

test('a reset looks for hypopg again after a call that names an extension, and once a minute has passed', async () => {
  let now = 1000;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    const { fake, driver } = driverFor();
    const resetOf = async (query: string): Promise<string[]> => {
      const [sent, released] = [fake.resets.length, fake.releases.length];
      await driver.executeResultSet(query);
      await expect.poll(() => fake.releases.length).toBeGreaterThan(released);
      // The first call also releases the connection probe's client, before its own reset has ended.
      await setImmediate();
      return fake.resets.slice(sent).map(({ text }) => text);
    };

    await expect(resetOf('SELECT 1')).resolves.toEqual([DISCARD_ALL, HYPOPG_RESET_FUNCTIONS]);
    await expect(resetOf('SELECT 2')).resolves.toEqual([DISCARD_ALL]);
    await expect(resetOf('create Extension hypopg')).resolves.toEqual([DISCARD_ALL, HYPOPG_RESET_FUNCTIONS]);
    await expect(resetOf('SELECT HypoPG_reset()')).resolves.toEqual([DISCARD_ALL, HYPOPG_RESET_FUNCTIONS]);
    now += 59_999;
    await expect(resetOf('SELECT 3')).resolves.toEqual([DISCARD_ALL]);
    now += 1;
    await expect(resetOf('SELECT 4')).resolves.toEqual([DISCARD_ALL, HYPOPG_RESET_FUNCTIONS]);
  } finally {
    clock.mockRestore();
  }
});

test('a reset that finds hypopg makes the later resets of the pool look for it too', async () => {
  const options: FakePoolOptions = {};
  const fake = createFakePool(undefined, options);
  const driver = new SqlDriver({ conn: new DbConnPool('postgresql://user:pass@localhost/db', () => fake.pool) });

  await driver.executeResultSet('SELECT 1');
  await expect.poll(() => fake.releases).toHaveLength(2);
  options.hypopgFunctions = HYPO_FUNCTIONS.map((found) => ({ ...found, loaded: false }));
  await driver.executeResultSet('CREATE EXTENSION hypopg');
  await driver.executeResultSet('SELECT 2');

  await expect.poll(() => fake.releases).toHaveLength(4);
  expect(fake.log.slice(-2)).toEqual([DISCARD_ALL, HYPOPG_RESET_FUNCTIONS]);
});

test('the reset does not call the hypopg functions on a connection that has not loaded the library', async () => {
  const fake = createFakePool(undefined, {
    hypopgFunctions: HYPO_FUNCTIONS.map((found) => ({ ...found, loaded: false })),
  });
  const driver = new SqlDriver({ conn: new DbConnPool('postgresql://user:pass@localhost/db', () => fake.pool) });

  await driver.executeResultSet('SELECT 2');

  await expect.poll(() => fake.releases).toEqual([undefined, false]);
  expect(fake.resets.map((q) => q.text)).toEqual([DISCARD_ALL, HYPOPG_RESET_FUNCTIONS]);
});

test('the reset calls the hypopg functions it finds, schema-qualified and quoted, in one statement', async () => {
  const fake = createFakePool(undefined, { hypopgFunctions: HYPO_FUNCTIONS });
  const driver = new SqlDriver({ conn: new DbConnPool('postgresql://user:pass@localhost/db', () => fake.pool) });

  await driver.executeResultSet('SELECT 2');

  await expect.poll(() => fake.releases).toEqual([undefined, false]);
  expect(fake.resets.map((q) => q.text)).toEqual([DISCARD_ALL, HYPOPG_RESET_FUNCTIONS, HYPO_CALL]);
});

test('a failed session reset destroys the connection and keeps the call result', async () => {
  const fake = createFakePool(({ text }) => [text === 'SELECT 2' ? rowsResult(TWO_ROWS) : noRowsResult], {
    hypopgFunctions: HYPO_FUNCTIONS,
    failReset: true,
  });
  const driver = new SqlDriver({
    conn: new DbConnPool('postgresql://user:pass@localhost/db', () => fake.pool),
    readOnly: true,
  });

  const result = await driver.executeResultSet('SELECT 2');

  expect(result.rows).toEqual(TWO_ROWS);
  await expect.poll(() => fake.releases).toEqual([undefined, true]);
});

function heldResetDriver(signal?: AbortSignal) {
  const { promise: resetGate, resolve } = Promise.withResolvers<undefined>();
  const fake = createFakePool(({ text }) => [text === 'SELECT 2' ? rowsResult(TWO_ROWS) : noRowsResult], { resetGate });
  const conn = new DbConnPool('postgresql://user:pass@localhost/db', () => fake.pool);
  const finishReset = () => {
    resolve(undefined);
  };
  return { fake, driver: new SqlDriver({ conn, signal }), finishReset };
}

test('a call returns before its session reset ends, and the next query of its driver waits for the reset', async () => {
  const { fake, driver, finishReset } = heldResetDriver();

  const first = await driver.executeResultSet('SELECT 2');
  expect(first.rows).toEqual(TWO_ROWS);
  expect(fake.releases).toEqual([undefined]);

  const second = driver.executeResultSet('SELECT 3');
  await setImmediate();
  expect(fake.log.slice(1)).toEqual(['BEGIN', 'SELECT 2', 'COMMIT', DISCARD_ALL]);

  finishReset();
  await second;
  expect(issued(fake)).toEqual(['BEGIN', 'SELECT 2', 'COMMIT', 'BEGIN', 'SELECT 3', 'COMMIT']);
});

test('cancelling a query that waits for the session reset before it rejects it at once', async () => {
  const controller = new AbortController();
  const { fake, driver } = heldResetDriver(controller.signal);
  await driver.executeResultSet('SELECT 2');

  const second = driver.executeResultSet('SELECT 3');
  controller.abort();

  await expect(second).rejects.toBeInstanceOf(QueryCancelledError);
  expect(issued(fake)).toEqual(['BEGIN', 'SELECT 2', 'COMMIT']);
});

test.each([
  {
    method: 'executeResultSet',
    run: (driver: SqlDriver, precheck: Precheck) => driver.executeResultSet('SELECT 1', null, { precheck }),
  },
  {
    method: 'executeTable',
    run: (driver: SqlDriver, precheck: Precheck) => driver.executeTable('SELECT 1', { precheck }),
  },
])('a refused precheck of $method rolls back before its query is sent and keeps the connection', async ({ run }) => {
  const { fake, conn, driver } = driverFor(
    ({ text }) => (text === 'SELECT shadows' ? [rowsResult(TWO_ROWS)] : [noRowsResult]),
    true
  );
  const precheck = {
    query: 'SELECT shadows',
    check: (rows: unknown[]) => {
      throw new CallRefusedError(`${rows.length} shadows`);
    },
  };

  await expect(run(driver, precheck)).rejects.toThrow('2 shadows');
  await run(driver, { ...precheck, check: () => {} });

  expect(issued(fake)).toEqual([
    'SET standard_conforming_strings = on',
    'BEGIN TRANSACTION READ ONLY; SELECT shadows',
    'ROLLBACK',
    'SET standard_conforming_strings = on',
    'BEGIN TRANSACTION READ ONLY; SELECT shadows',
    'SELECT 1',
    'ROLLBACK',
  ]);
  expect(conn.isValid).toBe(true);
  await expect.poll(() => fake.releases).toEqual([undefined, false, false]);
});

test('a precheck that returns no result refuses the call, never sends the query and keeps the connection', async () => {
  const { fake, driver } = driverFor(({ text }) => (text === 'SELECT shadows' ? [] : [noRowsResult]), true);
  const precheck = { query: 'SELECT shadows', check: () => {} };

  await expect(driver.executeResultSet('SELECT 1', null, { precheck })).rejects.toThrow(
    new CallRefusedError('The precheck query returned no result')
  );

  expect(issued(fake)).toEqual([
    'SET standard_conforming_strings = on',
    'BEGIN TRANSACTION READ ONLY; SELECT shadows',
    'ROLLBACK',
  ]);
  await expect.poll(() => fake.releases).toEqual([undefined, false]);
});

test('cancelling a call during its precheck cancels it, never sends the query and drops the connection', async () => {
  const controller = new AbortController();
  const fake = createFakePool(({ text }) => (text === 'SELECT shadows' ? fake.hang() : [noRowsResult]));
  const conn = new DbConnPool('postgresql://user:pass@localhost/db', () => fake.pool);
  const driver = new SqlDriver({ conn, signal: controller.signal });

  const pending = driver.executeResultSet('SELECT 1', null, {
    precheck: { query: 'SELECT shadows', check: () => {} },
  });
  await expect.poll(() => issued(fake)).toEqual(['BEGIN; SELECT shadows']);
  controller.abort();

  await expect(pending).rejects.toBeInstanceOf(QueryCancelledError);
  expect(issued(fake)).toEqual(['BEGIN; SELECT shadows', 'ROLLBACK']);
  expect(fake.releases).toEqual([undefined, true]);
});

test('each query of a transaction body is prechecked before it is sent', async () => {
  const { fake, driver } = driverFor(({ text }) => [text === 'SELECT shadows' ? rowsResult(TWO_ROWS) : noRowsResult]);
  const refused = {
    query: 'SELECT shadows',
    check: (rows: unknown[]) => {
      throw new CallRefusedError(`${rows.length} shadows`);
    },
  };

  const body = driver.transaction(async (tx) => {
    await tx.executeResultSet('SELECT 1', null, { precheck: { query: 'SELECT none', check: () => {} } });
    await tx.executeResultSet('SELECT 2', null, { precheck: refused });
  });

  await expect(body).rejects.toThrow('2 shadows');
  expect(issued(fake)).toEqual(['BEGIN', 'SELECT none', 'SELECT 1', 'SELECT shadows', 'ROLLBACK']);
});

test.each([
  { failure: 'a statement Postgres rejects', error: databaseError('no such table', '42P01'), level: 'WARNING' },
  { failure: 'a cancelled call', error: databaseError('canceling statement', '57014'), cancel: true, level: 'WARNING' },
  { failure: 'a server timeout', error: databaseError('statement timeout', '57014'), level: 'ERROR' },
  {
    failure: 'a connection lost in a cancelled call',
    error: new Error('socket hang up'),
    cancel: true,
    level: 'ERROR',
  },
])('$failure is logged at $level', async ({ error, cancel, level }) => {
  const controller = new AbortController();
  const { conn } = driverFor(({ text }) => {
    if (text === 'SELECT 2') {
      if (cancel) {
        controller.abort();
      }
      throw error;
    }
    return [noRowsResult];
  });
  const driver = new SqlDriver({ conn, signal: controller.signal });

  const logged = await loggedDuring(() => expect(queryRows(driver, 'SELECT 2')).rejects.toBeInstanceOf(Error));

  expect(logged).toContain(`${level}: Error executing query: ${error.message}\n`);
});

test('a call restricted mode refuses is logged at WARNING', async () => {
  const { driver } = driverFor();
  const refuse = () => Promise.reject(new CallRefusedError('not allowed'));

  const logged = await loggedDuring(() => expect(driver.transaction(refuse)).rejects.toThrow('not allowed'));

  expect(logged).toContain('WARNING: Error executing query: not allowed\n');
});

test('a lost connection destroys the client and makes the next call reconnect', async () => {
  let lost = true;
  const { fake, conn, driver } = driverFor(({ text }) => {
    if (text === 'SELECT 2' && lost) {
      lost = false;
      throw new Error('Connection terminated unexpectedly');
    }
    return [noRowsResult];
  });

  await expect(queryRows(driver, 'SELECT 2')).rejects.toThrow('Connection terminated unexpectedly');
  expect(conn.isValid).toBe(false);
  expect(conn.lastError).toBe('Connection terminated unexpectedly');
  expect(fake.releases.at(-1)).toBe(true);

  await queryRows(driver, 'SELECT 2');

  expect(fake.queries.filter((q) => q.text === 'SELECT 1')).toHaveLength(2);
  expect(conn.lastError).toBeNull();
});

test('a transaction runs its queries between one BEGIN and one COMMIT and returns the body value', async () => {
  const { fake, driver } = driverFor(({ text }) => (text === 'SELECT 1' ? [rowsResult(TWO_ROWS)] : [noRowsResult]));

  const count = await driver.transaction(async (tx) => {
    const first = await tx.executeResultSet('SELECT 1');
    await tx.executeResultSet('SELECT 2');
    return first.rows.length;
  });

  expect(count).toBe(2);
  expect(issued(fake)).toEqual(['BEGIN', 'SELECT 1', 'SELECT 2', 'COMMIT']);
});

test('a transaction body that throws its own error rolls back, rethrows it and keeps the connection', async () => {
  const { fake, conn, driver } = driverFor();
  const failure = new Error('body failed');

  await expect(
    driver.transaction(async (tx) => {
      await tx.executeResultSet('SELECT 1');
      throw failure;
    })
  ).rejects.toBe(failure);

  expect(issued(fake)).toEqual(['BEGIN', 'SELECT 1', 'ROLLBACK']);
  await expect.poll(() => fake.releases).toEqual([undefined, false]);
  expect(conn.isValid).toBe(true);
});

test('a transaction body that wraps a lost-connection error destroys the client and invalidates the pool', async () => {
  const { fake, conn, driver } = driverFor(({ text }) => {
    if (text === 'SELECT 2') {
      throw new Error('Connection terminated unexpectedly');
    }
    return [noRowsResult];
  });

  await expect(
    driver.transaction(async (tx) => {
      try {
        await tx.executeResultSet('SELECT 2');
      } catch (error) {
        throw new Error('wrapped', { cause: error });
      }
    })
  ).rejects.toThrow('wrapped');

  expect(conn.isValid).toBe(false);
  expect(fake.releases.at(-1)).toBe(true);
});

test('a transaction body that wraps a statement error keeps the client and the pool valid', async () => {
  const { fake, conn, driver } = driverFor(({ text }) => {
    if (text === 'SELECT 2') {
      throw databaseError('relation "missing" does not exist', '42P01');
    }
    return [noRowsResult];
  });

  await expect(
    driver.transaction(async (tx) => {
      try {
        await tx.executeResultSet('SELECT 2');
      } catch (error) {
        throw new Error('wrapped', { cause: error });
      }
    })
  ).rejects.toThrow('wrapped');

  expect(conn.isValid).toBe(true);
  await expect.poll(() => fake.releases.at(-1)).toBe(false);
});

test('a statement error whose rollback fails destroys the connection', async () => {
  const { fake, driver } = driverFor(({ text }) => {
    if (text === 'SELEC 1') {
      throw databaseError('syntax error at or near "SELEC"', '42601');
    }
    if (text === 'ROLLBACK') {
      throw new Error('Connection terminated unexpectedly');
    }
    return [noRowsResult];
  });

  await expect(queryRows(driver, 'SELEC 1')).rejects.toThrow('syntax error');

  expect(fake.releases.at(-1)).toBe(true);
});

test('a FATAL report is connection-level by its SQLSTATE even when the severity is localized', async () => {
  const { fake, conn, driver } = driverFor(({ text }) => {
    if (text === 'SELECT 2') {
      // databaseError leaves severity unset, as a check on the English word 'FATAL' would see a translated one.
      throw databaseError('terminating connection due to administrator command', '57P01');
    }
    return [noRowsResult];
  });

  await expect(queryRows(driver, 'SELECT 2')).rejects.toThrow('administrator command');

  expect(conn.isValid).toBe(false);
  expect(fake.releases.at(-1)).toBe(true);
});

test('a call cancelled before its statement is sent returns its connection to the pool', async () => {
  const controller = new AbortController();
  const fake = createFakePool(({ text }) => {
    if (text === 'BEGIN') {
      controller.abort();
    }
    return [noRowsResult];
  });
  const conn = new DbConnPool('postgresql://user:pass@localhost/db', () => fake.pool);
  const driver = new SqlDriver({ conn, signal: controller.signal });

  await expect(queryRows(driver, 'SELECT 2')).rejects.toBeInstanceOf(QueryCancelledError);

  expect(issued(fake)).toEqual(['BEGIN', 'ROLLBACK']);
  await expect.poll(() => fake.releases.at(-1)).toBe(false);
});

test('a checkout failure is recorded without invalidating the pool, and a later cancel keeps it recorded', async () => {
  const fake = createFakePool(({ text }) => (text === 'SELECT 2' ? fake.hang() : [noRowsResult]));
  let checkouts = 0;
  const pool: PoolLike = {
    connect: () => {
      checkouts += 1;
      return checkouts === 2 ? Promise.reject(new Error('sorry, too many clients already')) : fake.pool.connect();
    },
    end: fake.end,
  };
  const conn = new DbConnPool('postgresql://user:pass@localhost/db', () => pool);

  await expect(queryRows(new SqlDriver({ conn }), 'SELECT 2')).rejects.toThrow('too many clients');
  expect(conn.isValid).toBe(true);
  expect(conn.lastError).toBe('sorry, too many clients already');

  const controller = new AbortController();
  const cancelled = queryRows(new SqlDriver({ conn, signal: controller.signal }), 'SELECT 2');
  await expect.poll(() => fake.queries.some((q) => q.text === 'SELECT 2')).toBe(true);
  controller.abort();
  await expect(cancelled).rejects.toBeInstanceOf(QueryCancelledError);

  expect(conn.lastError).toBe('sorry, too many clients already');
});

test('a recorded error masks every password of a connection URL it echoes', async () => {
  const url = 'postgresql://user:first@secret@localhost/db?password=second';
  const conn = new DbConnPool(url, () => {
    // A message that starts with the URL takes obfuscatePassword's URL-only branch.
    throw new Error(`${url}: connection refused`);
  });

  await expect(queryRows(new SqlDriver({ conn }), 'SELECT 2')).rejects.toThrow('Connection attempt failed');

  expect(conn.lastError).not.toMatch(/first|second/u);
});

test('a recorded error masks the password of a URL whose text holds a replacement pattern such as $&', async () => {
  const url = 'postgresql://user:p@hunter2@localhost/db$&';
  const conn = new DbConnPool(url, () => {
    throw new Error(`could not connect to ${url}`);
  });

  await expect(queryRows(new SqlDriver({ conn }), 'SELECT 2')).rejects.toThrow('Connection attempt failed');

  expect(conn.lastError).not.toContain('hunter2');
});

test('cancelling a call that waits for a free connection rejects it at once and releases the late connection', async () => {
  const fake = createFakePool();
  let freeConnection = () => {};
  const waitForFree = new Promise<void>((resolve) => {
    freeConnection = resolve;
  });
  let checkouts = 0;
  const pool: PoolLike = {
    connect: () => {
      checkouts += 1;
      // The first checkout is the pool probe; the call's own checkout waits as if the pool were full.
      return checkouts === 1 ? fake.pool.connect() : waitForFree.then(() => fake.pool.connect());
    },
    end: fake.end,
  };
  const conn = new DbConnPool('postgresql://user:pass@localhost/db', () => pool);
  const controller = new AbortController();
  const driver = new SqlDriver({ conn, signal: controller.signal });

  const pending = queryRows(driver, 'SELECT 2');
  await expect.poll(() => checkouts).toBe(2);
  controller.abort();
  await expect(pending).rejects.toBeInstanceOf(QueryCancelledError);

  freeConnection();
  await expect.poll(() => fake.releases).toHaveLength(2);
  expect(issued(fake)).toEqual([]);
});

test('connecting to a server that never answers fails after the connect timeout', { timeout: 5000 }, async () => {
  const sockets = new Set<Socket>();
  const silent = createNetServer((socket) => {
    sockets.add(socket);
  });
  await new Promise<void>((resolve) => {
    silent.listen(0, '127.0.0.1', resolve);
  });
  const address = silent.address();
  if (address === null || typeof address === 'string') {
    throw new Error('expected a TCP address');
  }
  const { port } = address;
  const conn = new DbConnPool(`postgresql://user:pass@127.0.0.1:${port}/db`, createPoolFactory(200));
  try {
    await expect(queryRows(new SqlDriver({ conn }), 'SELECT 2')).rejects.toThrow('timeout');
  } finally {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise((resolve) => {
      silent.close(resolve);
    });
  }
});

test('executeResultSet reports no columns for statements that produce no result set', async () => {
  const { fake, driver } = driverFor();

  const result = await driver.executeResultSet('DELETE FROM test');

  expect(result).toEqual({ columns: [], rows: [] });
  expect(issued(fake)).toEqual(['BEGIN', 'DELETE FROM test', 'COMMIT']);
});

test('executeResultSet returns the rows of the last statement of a multi-statement query', async () => {
  const { driver } = driverFor(({ text }) =>
    text.includes(';') ? [rowsResult([{ first: 1 }]), rowsResult(TWO_ROWS)] : [noRowsResult]
  );

  const result = await queryRows(driver, 'SELECT 1 AS first; SELECT * FROM test');

  expect(result.map((row) => row.id)).toEqual([1, 2]);
});

test('executeResultSet reports no columns when the last statement of a multi-statement query has no result set', async () => {
  const { driver } = driverFor(({ text }) =>
    text.includes(';') ? [rowsResult(TWO_ROWS), noRowsResult] : [noRowsResult]
  );

  const result = await driver.executeResultSet('SELECT * FROM test; DELETE FROM test');

  expect(result).toEqual({ columns: [], rows: [] });
});

test('executeResultSet passes params to the query', async () => {
  const { fake, driver } = driverFor(() => [rowsResult(TWO_ROWS)]);

  await driver.executeResultSet('SELECT * FROM test WHERE id = $1', [1]);

  expect(fake.queries).toContainEqual({
    text: 'SELECT * FROM test WHERE id = $1',
    values: [1],
  });
});

test('executeResultSet returns rows from the pool connection', async () => {
  const { driver } = driverFor(() => [rowsResult(TWO_ROWS)]);

  const result = await queryRows(driver, 'SELECT * FROM test');

  expect(result).toEqual(TWO_ROWS);
});

test('a connection failure rejects executeResultSet and marks the pool invalid', async () => {
  const conn = new DbConnPool('postgresql://user:pass@localhost/db', () => {
    throw new Error('Connection failed');
  });
  const driver = new SqlDriver({ conn });

  await expect(queryRows(driver, 'SELECT * FROM test')).rejects.toThrow('Connection failed');

  expect(conn.isValid).toBe(false);
  expect(conn.lastError).toContain('Connection failed');
});

test('a driver created from engineUrl builds its pool on connect', () => {
  const driver = new SqlDriver({
    engineUrl: 'postgresql://user:pass@localhost/db',
  });
  expect(driver.conn).toBeUndefined();

  const conn = driver.connect();

  expect(conn).toBeInstanceOf(DbConnPool);
  expect(conn.connectionUrl).toBe('postgresql://user:pass@localhost/db');
  expect(driver.conn).toBe(conn);
});

test('a driver without conn or engineUrl cannot be created', () => {
  expect(() => new SqlDriver({})).toThrow('Either conn or engineUrl must be provided');
});

test('executeResultSet on a failed pool probe does not run the query', async () => {
  const query = vi.fn();
  const { driver } = driverFor(({ text }) => {
    query(text);
    throw new Error('probe failed');
  });

  await expect(queryRows(driver, 'SELECT 2')).rejects.toThrow('Connection attempt failed');

  expect(query).toHaveBeenCalledExactlyOnceWith('SELECT 1');
});

test('poolConfig defaults application_name to postgres-mcp for a plain URI', () => {
  expect(poolConfig('postgresql://user:pass@localhost/db', {}).application_name).toBe('postgres-mcp');
});

test('poolConfig keeps an application_name given in the URI', () => {
  expect(poolConfig('postgresql://user:pass@localhost/db?application_name=mine', {}).application_name).toBeUndefined();
});

test('poolConfig keeps an application_name given by PGAPPNAME', () => {
  expect(poolConfig('postgresql://user:pass@localhost/db', { PGAPPNAME: 'mine' }).application_name).toBeUndefined();
});

/** The client a pool with the config for `uri` would connect. */
function clientFor(uri: string) {
  const config = poolConfig(uri, {});
  const Client: new (config: pg.PoolConfig) => object = config.Client ?? pg.Client;
  return new Client(config);
}

test.each([
  ...['a/b', 'a?b', 'a#b', 'a$b', 'a&b', 'a+b', 'a,b', 'a;b', 'a:b', 'a=b', 'a@b', 'a%2Fb', 'a%b', 'a b', 'é/x'].map(
    (name) => [`postgresql://user:pass@localhost/${encodeURIComponent(name)}`, name]
  ),
  ['postgresql://user:pass@localhost/a%2fb', 'a/b'],
  ['postgresql://user:pass@/a%2Fb?host=/var/run/postgresql', 'a/b'],
  // pg accepts any scheme.
  ['pg://user:pass@localhost/a%2Fb', 'a/b'],
])('a pool for %s connects to the database %s', (uri, name) => {
  expect(clientFor(uri)).toMatchObject({ database: name, connectionParameters: { database: name } });
});

test('a pool for a database name with a reserved character keeps the rest of the URI', () => {
  const uri = (database: string) => `postgresql://someone:pass@db.example:6543/${database}?ssl=no-verify&log=1`;
  const { ssl } = new pg.Client(uri('plain'));

  const config = poolConfig(uri('a%2Fb'), {});

  expect(clientFor(uri('a%2Fb'))).toMatchObject({ host: 'db.example', port: 6543, user: 'someone', ssl });
  // A URI parameter is no pool option.
  expect(config).not.toHaveProperty('log');
});

test.each([
  ['postgresql://user:pass@localhost/a%2F%zz', 'a%2F%zz'],
  ['socket:/var/run/pg%40x?db=app', 'app'],
])('a pool for %s connects to the database pg reads from it', (uri, name) => {
  expect(clientFor(uri)).toHaveProperty('database', name);
});

test('a 57014 on a later statement is judged by that statement alone, not by the time since the body began', async () => {
  let now = 0;
  const { driver } = driverFor(({ text }) => {
    if (text === 'SELECT slow') {
      now += 60_000;
    }
    if (text === 'SELECT cancelled') {
      throw databaseError('canceling statement due to user request', '57014');
    }
    return [noRowsResult];
  });
  const timed = new SqlDriver({ conn: driver.connect(), statementTimeoutSeconds: 30 });
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);

  const failure: unknown = await timed
    .transaction(async (tx) => {
      await tx.executeResultSet('SELECT slow');
      return await tx.executeResultSet('SELECT cancelled');
    })
    .catch((error: unknown) => error);
  clock.mockRestore();

  expect(failure).toBeInstanceOf(pg.DatabaseError);
});

test.each([
  { restrictedSession: false, expected: QueryTimeoutError },
  { restrictedSession: true, expected: RestrictedQueryTimeoutError },
])(
  'a transaction body statement that runs past statement_timeout fails with $expected.name',
  async ({ restrictedSession, expected }) => {
    let now = 0;
    const { driver } = driverFor(({ text }) => {
      if (text === 'SELECT slow') {
        now += 60_000;
        throw databaseError('canceling statement due to statement timeout', '57014');
      }
      return [noRowsResult];
    });
    const timed = new SqlDriver({ conn: driver.connect(), statementTimeoutSeconds: 30 });
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);

    const failure: unknown = await timed
      .transaction(
        async (tx) => {
          await tx.executeResultSet('SELECT 1');
          return await tx.executeResultSet('SELECT slow');
        },
        { restrictedSession }
      )
      .catch((error: unknown) => error);
    clock.mockRestore();

    expect(failure).toBeInstanceOf(expected);
    expect(failure instanceof RestrictedQueryTimeoutError).toBe(restrictedSession);
  }
);

test('a call cancelled between two queries of a transaction never sends the second', async () => {
  const controller = new AbortController();
  const { fake, conn } = driverFor(({ text }) => {
    if (text === 'SELECT first') {
      controller.abort();
    }
    return [noRowsResult];
  });
  const cancellable = new SqlDriver({ conn, signal: controller.signal });

  const pending = cancellable.transaction(async (tx) => {
    await tx.executeResultSet('SELECT first');
    return await tx.executeResultSet('SELECT second');
  });

  await expect(pending).rejects.toBeInstanceOf(QueryCancelledError);
  expect(issued(fake)).not.toContain('SELECT second');
});

test('parameterTypes prepares the statement in a read-only transaction, even on a writable driver', async () => {
  const { fake, driver } = driverFor(({ text }) =>
    text.startsWith('SELECT parameter_types') ? [rowsResult([{ parameter_types: [1082, 2950] }])] : [noRowsResult]
  );

  await expect(driver.parameterTypes('INSERT INTO t (day, u) VALUES ($1, $2)')).resolves.toEqual([1082, 2950]);

  expect(issued(fake)).toEqual([
    'SET standard_conforming_strings = on',
    'BEGIN TRANSACTION READ ONLY',
    'PREPARE postgres_mcp_types AS INSERT INTO t (day, u) VALUES ($1, $2)',
    expect.stringContaining('pg_catalog.pg_prepared_statements'),
    'ROLLBACK',
  ]);
});

test('parameterTypes refuses a second statement without sending anything', async () => {
  const { fake, driver } = driverFor();

  await expect(driver.parameterTypes('SELECT $1; DELETE FROM t')).rejects.toBeInstanceOf(MultipleStatementsError);

  expect(fake.log).toEqual([]);
});
