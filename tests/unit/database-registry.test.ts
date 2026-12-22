import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type { DiscoverySource, ExplicitDatabase, RegistryOptions } from '../../src/database-registry.ts';
import { DatabaseAccessError, DatabaseRegistry } from '../../src/database-registry.ts';
import { AccessMode, getSqlDriver } from '../../src/sql/driver-factory.ts';
import { getPostgresVersion, resetPostgresVersionCache } from '../../src/sql/extension-utils.ts';
import type { SqlExecutor } from '../../src/sql/safe-sql.ts';
import { queryRows } from '../../src/sql/safe-sql.ts';
import { DbConnPool, QueryCancelledError } from '../../src/sql/sql-driver.ts';
import { fakeExecutor } from '../support/fake-executor.ts';
import type { QueryHandler } from '../support/fake-pool.ts';
import { createFakePool, databaseError, noRowsResult, rowsResult } from '../support/fake-pool.ts';

const APP_DB: ExplicitDatabase = { name: 'app', source: 'cli', uri: { uri: 'postgresql://h/app' } };

type FakePool = ReturnType<typeof createFakePool>;

/** Pool factory that hands out one fake pool per call and records the URLs it was given. */
function setup(handler: QueryHandler = () => [noRowsResult]) {
  const urls: string[] = [];
  const fakes: FakePool[] = [];
  const poolFactory = (url: string) => {
    urls.push(url);
    const fake = createFakePool(handler);
    fakes.push(fake);
    return fake.pool;
  };
  return { urls, fakes, poolFactory };
}

function datnames(names: string[]): QueryHandler {
  return ({ text }) =>
    text.includes('pg_database') ? [rowsResult(names.map((datname) => ({ datname })))] : [noRowsResult];
}

/** A discovery source on `host`, resolved the way `src/config.ts` resolves `postgresql://u:p@host:5432/postgres`. */
function serverAt(host: string, overrides: Partial<DiscoverySource> = {}): DiscoverySource {
  const uri = { uri: `postgresql://u:p@${host}:5432/postgres`, label: `${host}:5432` };
  return { uri, prefix: '', include: ['*'], exclude: [], ...overrides };
}

function source(overrides: Partial<DiscoverySource> = {}): DiscoverySource {
  return serverAt('h', overrides);
}

function registry(options: Partial<RegistryOptions>) {
  return new DatabaseRegistry({
    accessMode: AccessMode.UNRESTRICTED,
    idleMinutes: 10,
    statementTimeoutSeconds: 0,
    trustedRoles: [],
    databases: [],
    servers: [],
    ...options,
  });
}

const query = (driver: SqlExecutor) => queryRows(driver, 'SELECT 1 AS one');

beforeEach(() => {
  vi.useFakeTimers();
  resetPostgresVersionCache();
});

afterEach(() => {
  vi.useRealTimers();
});

test('opens a pool on first use, not at construction', async () => {
  const { urls, poolFactory } = setup();
  const reg = registry({
    poolFactory,
    databases: [APP_DB],
  });
  expect(urls).toEqual([]);

  await reg.use('app', query);
  await reg.use('app', query);

  expect(urls).toEqual(['postgresql://h/app']);
});

test('closes the pool after the idle time', async () => {
  const { fakes, poolFactory } = setup();
  const reg = registry({
    poolFactory,
    idleMinutes: 5,
    databases: [APP_DB],
  });

  await reg.use('app', query);
  await vi.advanceTimersByTimeAsync(4 * 60_000);
  expect(fakes[0]?.end).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);

  expect(fakes[0]?.end).toHaveBeenCalledOnce();
});

test('does not close a pool while a call is in flight', async () => {
  const { fakes, poolFactory } = setup();
  const reg = registry({
    poolFactory,
    idleMinutes: 1,
    databases: [APP_DB],
  });
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const running = reg.use('app', async (driver) => {
    await query(driver);
    await gate;
  });
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(fakes[0]?.end).not.toHaveBeenCalled();

  release();
  await running;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fakes[0]?.end).toHaveBeenCalledOnce();
});

test('a call arriving while an idle pool is closing gets a new pool', async () => {
  const { fakes, poolFactory } = setup();
  const reg = registry({ poolFactory, idleMinutes: 1, databases: [APP_DB] });
  await reg.use('app', query);
  // The first pool never finishes ending.
  fakes[0]?.end.mockReturnValue(new Promise<void>(() => {}));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fakes[0]?.end).toHaveBeenCalledOnce();

  await reg.use('app', query);

  expect(fakes).toHaveLength(2);
  expect(fakes[1]?.queries.map((q) => q.text)).toContainEqual(expect.stringContaining('SELECT 1 AS one'));
});

test('a name that rediscovery moves to another server gets a new pool and the old one closes', async () => {
  const servers = { a: ['app'], b: [] as string[] };
  const opened: { url: string; fake: FakePool }[] = [];
  const reg = registry({
    servers: [serverAt('a'), serverAt('b')],
    poolFactory: (url) => {
      const host = new URL(url).hostname === 'a' ? 'a' : 'b';
      const fake = createFakePool(({ text }) =>
        text.includes('pg_database') ? [rowsResult(servers[host].map((datname) => ({ datname })))] : [noRowsResult]
      );
      opened.push({ url, fake });
      return fake.pool;
    },
  });
  await reg.use('app', query);
  const first = opened.find(({ url }) => url === 'postgresql://u:p@a:5432/app');

  servers.a = [];
  servers.b = ['app'];
  await reg.list();
  await reg.use('app', query);

  expect(first?.fake.end).toHaveBeenCalledOnce();
  const second = opened.find(({ url }) => url === 'postgresql://u:p@b:5432/app');
  expect(second?.fake.queries.map((q) => q.text)).toContainEqual(expect.stringContaining('SELECT 1 AS one'));
});

test('a server whose uri is an error lists the error and its databases are unknown', async () => {
  const { urls, poolFactory } = setup(datnames(['one']));
  const error = 'environment variable SERVER_URI is not set';
  const reg = registry({ poolFactory, servers: [source({ uri: { error, label: '' }, prefix: 'p-' })] });

  await expect(reg.list()).resolves.toEqual({ servers: [{ server: '', prefix: 'p-', error, databases: [] }] });
  await expect(reg.use('p-one', query)).rejects.toThrow(
    'Unknown database "p-one". Call list_databases to see the available databases. Discovery failed on p-: environment variable SERVER_URI is not set.'
  );
  expect(urls).toEqual([]);
});

test('a second call restarts the idle timer', async () => {
  const { fakes, poolFactory } = setup();
  const reg = registry({ poolFactory, idleMinutes: 5, databases: [APP_DB] });

  await reg.use('app', query);
  await vi.advanceTimersByTimeAsync(4 * 60_000);
  await reg.use('app', query);
  await vi.advanceTimersByTimeAsync(4 * 60_000);
  expect(fakes[0]?.end).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);

  expect(fakes[0]?.end).toHaveBeenCalledOnce();
});

test('never closes when idleMinutes is 0', async () => {
  const { fakes, poolFactory } = setup();
  const reg = registry({
    poolFactory,
    idleMinutes: 0,
    databases: [APP_DB],
  });

  await reg.use('app', query);
  await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);

  expect(fakes[0]?.end).not.toHaveBeenCalled();
});

test('an explicit database wins over a discovered one of the same name', async () => {
  const { urls, poolFactory } = setup(datnames(['app']));
  const reg = registry({
    poolFactory,
    databases: [{ name: 'app', source: 'config', uri: { uri: 'postgresql://explicit/app' } }],
    servers: [source()],
  });

  await reg.use('app', query);

  expect(urls).toEqual(['postgresql://explicit/app']);
});

test('rejects a name discovered on two servers unless a prefix separates them', async () => {
  const { poolFactory } = setup(datnames(['shared']));
  const clash = registry({ poolFactory, servers: [source(), serverAt('other')] });

  await expect(clash.use('shared', query)).rejects.toThrow(
    'Database "shared" is found on more than one server; set a distinct "prefix" on the servers in the config file.'
  );

  const distinct = registry({
    poolFactory,
    servers: [source(), serverAt('other', { prefix: 'b-' })],
  });
  await expect(distinct.use('b-shared', query)).resolves.toEqual([]);
});

test('a discovered name that an explicit database also uses is listed with the explicit database only', async () => {
  const { poolFactory } = setup(datnames(['app']));
  const reg = registry({ poolFactory, databases: [{ ...APP_DB, source: 'config' }], servers: [source()] });

  await expect(reg.list()).resolves.toEqual({ config: ['app'], servers: [{ server: 'h:5432', databases: [] }] });
});

test('list shows a name found on two servers as an error entry', async () => {
  const { poolFactory } = setup(datnames(['shared']));
  const reg = registry({
    poolFactory,
    servers: [source(), serverAt('other')],
  });

  const { servers } = await reg.list();

  const shared = {
    database: 'shared',
    state: 'error',
    error: expect.stringContaining('found on more than one server') as unknown,
  };
  expect(servers?.map(({ databases }) => databases)).toEqual([[shared], [shared]]);
});

test('reports a database whose uri could not be resolved', async () => {
  const { poolFactory } = setup();
  const reg = registry({
    poolFactory,
    databases: [{ name: 'app', source: 'config', uri: { error: 'environment variable APP_DATABASE_URI is not set' } }],
  });

  await expect(reg.use('app', query)).rejects.toThrow(
    'Database "app": environment variable APP_DATABASE_URI is not set'
  );
  await expect(reg.list()).resolves.toEqual({
    config: [
      { database: 'app', state: 'error', error: 'Database "app": environment variable APP_DATABASE_URI is not set' },
    ],
  });
});

test('unknown names within 30 seconds of a discovery fail without another one, and a later call finds a database created since', async () => {
  let names = ['one'];
  const discoveries = vi.fn();
  const { poolFactory } = setup((recorded) => {
    if (recorded.text.includes('pg_database')) {
      discoveries();
    }
    return datnames(names)(recorded);
  });
  const unusable = source({ uri: { error: 'environment variable SERVER_URI is not set', label: '' }, prefix: 'p-' });
  const reg = registry({ poolFactory, servers: [source(), unusable] });

  await expect(reg.use('two', query)).rejects.toThrow(
    'Unknown database "two". Call list_databases to see the available databases.'
  );
  names = ['one', 'two'];
  await vi.advanceTimersByTimeAsync(29_999);
  await expect(reg.use('three', query)).rejects.toThrow('Unknown database "three"');
  expect(discoveries).toHaveBeenCalledOnce();

  await vi.advanceTimersByTimeAsync(1);
  await reg.use('two', query);

  expect(discoveries).toHaveBeenCalledTimes(2);
});

test('a database is found on the first call after its server recovers, though discovery succeeded before and on the other server', async () => {
  const servers = { a: ['one'], b: [] as string[] };
  let down = false;
  const reg = registry({
    servers: [serverAt('a'), serverAt('b')],
    poolFactory: (url) => {
      const host = new URL(url).hostname === 'a' ? 'a' : 'b';
      return createFakePool((recorded) => {
        if (down && host === 'b') {
          throw new Error('connection refused');
        }
        return datnames(servers[host])(recorded);
      }).pool;
    },
  });
  await reg.list();
  down = true;
  await reg.list();

  down = false;
  servers.b = ['two'];

  await expect(reg.use('two', query)).resolves.toEqual([]);
});

test('a cancelled listing leaves unknown names failing without another discovery', async () => {
  let hanging = false;
  const discoveries = vi.fn();
  const { fakes, poolFactory } = setup((recorded) => {
    if (recorded.text.includes('pg_database')) {
      discoveries();
      const [server] = fakes;
      if (hanging && server) {
        return server.hang();
      }
    }
    return datnames(['one'])(recorded);
  });
  const reg = registry({ poolFactory, servers: [source()] });
  await reg.list();
  hanging = true;
  const controller = new AbortController();
  const cancelled = reg.list({ signal: controller.signal }).then(
    () => null,
    (error: unknown) => error
  );
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await expect(cancelled).resolves.toBeInstanceOf(QueryCancelledError);
  await vi.advanceTimersByTimeAsync(0);
  hanging = false;

  await expect(reg.use('two', query)).rejects.toThrow('Unknown database "two"');

  expect(discoveries).toHaveBeenCalledTimes(2);
});

test('an unknown name is looked up again after a cancelled discovery', async () => {
  let hanging = true;
  const { fakes, poolFactory } = setup((recorded) => {
    const [server] = fakes;
    return hanging && server && recorded.text.includes('pg_database') ? server.hang() : datnames(['app'])(recorded);
  });
  const reg = registry({ poolFactory, servers: [source()] });
  const controller = new AbortController();
  const cancelled = reg.use('app', query, { signal: controller.signal }).then(
    () => null,
    (error: unknown) => error
  );
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await expect(cancelled).resolves.toBeInstanceOf(QueryCancelledError);
  await vi.advanceTimersByTimeAsync(0);

  hanging = false;

  await expect(reg.use('app', query)).resolves.toEqual([]);
});

test('a name that vanishes from discovery has its pool closed and becomes unknown', async () => {
  let names = ['one'];
  const { urls, fakes, poolFactory } = setup((recorded) => datnames(names)(recorded));
  const reg = registry({ poolFactory, servers: [source()] });
  await reg.use('one', query);

  names = [];
  await reg.list();

  expect(fakes[urls.indexOf('postgresql://u:p@h:5432/one')]?.end).toHaveBeenCalledOnce();
  await expect(reg.use('one', query)).rejects.toThrow('Unknown database "one"');
});

test('a driver that cannot be created fails the call with a masked DatabaseAccessError', async () => {
  const reg = registry({
    databases: [APP_DB],
    getSqlDriver: () => {
      throw new Error('cannot use postgresql://u:secret@h/app');
    },
  });

  const failure = reg.use('app', query);

  await expect(failure).rejects.toBeInstanceOf(DatabaseAccessError);
  await expect(failure).rejects.toThrow(/cannot use postgresql:\/\/u:.*@h\/app/u);
  await expect(failure).rejects.not.toThrow(/secret/u);
});

test('a driver that cannot be created for discovery is reported on its server, masked', async () => {
  const reg = registry({
    servers: [source()],
    getSqlDriver: () => {
      throw new Error('cannot use postgresql://u:secret@h/postgres');
    },
  });

  const { servers } = await reg.list();

  expect(servers?.[0]?.error).toMatch(/cannot use postgresql:\/\/u:.*@h\/postgres/u);
  expect(servers?.[0]?.error).not.toContain('secret');
});

test('a discovered name with a reserved URL character is usable and opens its escaped URL', async () => {
  const { urls, poolFactory } = setup(datnames(['a/b?c#d']));
  const reg = registry({ poolFactory, servers: [source()] });

  const { servers } = await reg.list();
  await reg.use('a/b?c#d', query);

  expect(servers?.[0]?.databases).toEqual(['a/b?c#d']);
  expect(urls).toContain('postgresql://u:p@h:5432/a%2Fb%3Fc%23d');
});

test('discovered databases named "." and ".." are errors and get no pool', async () => {
  const { urls, poolFactory } = setup(datnames(['.', '..']));
  const reg = registry({ poolFactory, servers: [source()] });

  const { servers } = await reg.list();

  const error = expect.stringContaining('cannot be used') as unknown;
  expect(servers?.[0]?.databases).toEqual([
    { database: '.', state: 'error', error },
    { database: '..', state: 'error', error },
  ]);
  await expect(reg.use('.', query)).rejects.toThrow('Database "." cannot be used');
  await expect(reg.use('..', query)).rejects.toThrow('Database ".." cannot be used');
  expect(urls).toEqual(['postgresql://u:p@h:5432/postgres']);
});

test('an unknown name names the servers whose discovery failed', async () => {
  const { poolFactory } = setup(() => {
    throw new Error('connection refused');
  });
  const reg = registry({ poolFactory, servers: [source()] });

  await expect(reg.use('missing', query)).rejects.toThrow(
    'Unknown database "missing". Call list_databases to see the available databases. Discovery failed on h:5432: Connection attempt failed: connection refused.'
  );
});

test('a pool whose last query failed still lists as open while its idle timer runs', async () => {
  const { poolFactory } = setup(({ text }) => {
    if (text.includes('SELECT 1 AS one')) {
      throw new Error('syntax error');
    }
    return [noRowsResult];
  });
  const reg = registry({ poolFactory, idleMinutes: 5, databases: [APP_DB] });
  await expect(reg.use('app', query)).rejects.toThrow('syntax error');

  const { cli } = await reg.list();

  expect(cli?.[0]).toMatchObject({ database: 'app', state: 'open', idle_seconds_left: 300 });
});

test('after a successful call the pool lists as open with the idle seconds counting down', async () => {
  const { poolFactory } = setup();
  const reg = registry({ poolFactory, idleMinutes: 5, databases: [APP_DB] });
  await reg.use('app', query);

  const before = await reg.list();
  await vi.advanceTimersByTimeAsync(60_000);
  const after = await reg.list();

  expect(before.cli).toEqual([{ database: 'app', state: 'open', idle_seconds_left: 300 }]);
  expect(after.cli).toEqual([{ database: 'app', state: 'open', idle_seconds_left: 240 }]);
});

test('an open pool with a call running lists without idle seconds', async () => {
  const { poolFactory } = setup();
  const reg = registry({ poolFactory, idleMinutes: 5, databases: [APP_DB] });
  const { promise: gate, resolve: release } = Promise.withResolvers<undefined>();
  const running = reg.use('app', async (driver) => {
    await query(driver);
    await gate;
  });
  await vi.advanceTimersByTimeAsync(0);

  const { cli } = await reg.list();

  expect(cli).toEqual([{ database: 'app', state: 'open' }]);
  release(undefined);
  await running;
});

test('a pool that could not connect lists as closed with its error and no idle seconds', async () => {
  const { poolFactory } = setup(() => {
    throw new Error('connection refused');
  });
  const reg = registry({ poolFactory, idleMinutes: 5, databases: [APP_DB] });
  await expect(reg.use('app', query)).rejects.toThrow('connection refused');

  const { cli } = await reg.list();

  expect(cli).toEqual([{ database: 'app', state: 'closed', last_error: 'connection refused' }]);
});

test('closeAll also closes a pool retired while its call is still running', async () => {
  let names = ['one'];
  const { urls, fakes, poolFactory } = setup((recorded) => datnames(names)(recorded));
  const reg = registry({ poolFactory, servers: [source()] });
  const { promise: gate, resolve: release } = Promise.withResolvers<undefined>();
  const running = reg.use('one', async (driver) => {
    await query(driver);
    await gate;
  });
  await vi.advanceTimersByTimeAsync(0);

  names = [];
  await reg.list();
  const retired = fakes[urls.indexOf('postgresql://u:p@h:5432/one')];
  expect(retired?.end).not.toHaveBeenCalled();
  await reg.closeAll();

  expect(retired?.end).toHaveBeenCalledOnce();
  release(undefined);
  await running;
});

test('a pool retired while calls run closes by itself when the last of them ends', async () => {
  let names = ['one'];
  const { urls, fakes, poolFactory } = setup((recorded) => datnames(names)(recorded));
  const reg = registry({ poolFactory, servers: [source()] });
  const { promise: gate, resolve: release } = Promise.withResolvers<undefined>();
  const { promise: firstGate, resolve: releaseFirst } = Promise.withResolvers<undefined>();
  const first = reg.use('one', async () => {
    await firstGate;
  });
  const running = reg.use('one', async (driver) => {
    await query(driver);
    await gate;
  });
  await vi.advanceTimersByTimeAsync(0);
  names = [];
  await reg.list();
  const retired = fakes[urls.indexOf('postgresql://u:p@h:5432/one')];
  releaseFirst(undefined);
  await first;
  await vi.advanceTimersByTimeAsync(0);
  expect(retired?.end).not.toHaveBeenCalled();

  release(undefined);
  await running;
  await vi.advanceTimersByTimeAsync(0);

  expect(retired?.end).toHaveBeenCalledOnce();
});

test('closeAll cancels a statement still running, so its call fails and the pool closes', async () => {
  let fake: FakePool | undefined;
  const poolFactory = () => {
    fake = createFakePool(({ text }) => (text.includes('pg_sleep') && fake ? fake.hang() : [noRowsResult]));
    return fake.pool;
  };
  const reg = registry({ poolFactory, databases: [APP_DB] });
  const running = reg.use('app', (driver) => queryRows(driver, 'SELECT pg_sleep(60)'));
  const settled = running.then(
    () => null,
    (error: unknown) => error
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(fake?.cancel).not.toHaveBeenCalled();

  await reg.closeAll();

  await expect(settled).resolves.toBeInstanceOf(QueryCancelledError);
  expect(fake?.cancel).toHaveBeenCalledOnce();
  expect(fake?.end).toHaveBeenCalledOnce();
});

test('the discovery query passes restricted-mode validation', async () => {
  const { fakes, poolFactory } = setup(datnames(['app']));
  const reg = registry({ poolFactory, accessMode: AccessMode.RESTRICTED, servers: [source()] });

  const { servers } = await reg.list();

  expect(servers?.[0]?.databases).toEqual(['app']);
  expect(fakes[0]?.queries.some(({ text }) => text.includes('pg_database'))).toBe(true);
});

test('applies include, exclude and prefix, and points each database at its own URI', async () => {
  const { urls, poolFactory } = setup(datnames(['app1', 'app2', 'my db', 'postgres']));
  const reg = registry({
    poolFactory,
    servers: [source({ prefix: 'stg-', include: ['app?', 'my *', 'postgres'], exclude: ['postgres', 'app2'] })],
  });

  const { servers } = await reg.list();
  expect(servers).toEqual([{ server: 'h:5432', prefix: 'stg-', databases: ['stg-app1', 'stg-my db'] }]);

  await reg.use('stg-my db', query);
  expect(urls.at(-1)).toBe('postgresql://u:p@h:5432/my%20db');
});

test('keeps the version cache separate for each connection pool', async () => {
  const versioned =
    (version: string): QueryHandler =>
    ({ text }) =>
      text === 'SHOW server_version_num' ? [rowsResult([{ server_version_num: version }])] : [noRowsResult];
  const a = createFakePool(versioned('150004'));
  const b = createFakePool(versioned('160002'));

  const versionA = await getPostgresVersion(
    getSqlDriver(AccessMode.UNRESTRICTED, new DbConnPool('postgresql://h/a', () => a.pool), {
      statementTimeoutSeconds: 0,
      trustedRoles: [],
    })
  );
  const versionB = await getPostgresVersion(
    getSqlDriver(AccessMode.UNRESTRICTED, new DbConnPool('postgresql://h/b', () => b.pool), {
      statementTimeoutSeconds: 0,
      trustedRoles: [],
    })
  );

  expect([versionA, versionB]).toEqual([15, 16]);
});

test('caches the version per executor when the executor has no pool', async () => {
  const executor = (version: string) => {
    const driver: SqlExecutor = fakeExecutor(() => [{ server_version_num: version }]);
    return { executeResultSet: driver.executeResultSet, driver };
  };
  const a = executor('150004');
  const b = executor('160002');

  const versions = [
    await getPostgresVersion(a.driver),
    await getPostgresVersion(a.driver),
    await getPostgresVersion(b.driver),
  ];

  expect(versions).toEqual([15, 15, 16]);
  expect(a.executeResultSet).toHaveBeenCalledOnce();
});

test('reads the major version of a pre-release server from server_version_num', async () => {
  // A server reporting server_version 17beta1 sends server_version_num 170000.
  const driver: SqlExecutor = fakeExecutor(() => [{ server_version_num: '170000' }]);

  await expect(getPostgresVersion(driver)).resolves.toBe(17);
});

test('a call for an unknown name cancelled during discovery fails as cancelled and cancels the discovery query', async () => {
  let fake: FakePool | undefined;
  const poolFactory = () => {
    fake = createFakePool(({ text }) => (text.includes('pg_database') && fake ? fake.hang() : [noRowsResult]));
    return fake.pool;
  };
  const reg = registry({ poolFactory, servers: [source()] });
  const controller = new AbortController();
  const settled = reg.use('missing', query, { signal: controller.signal }).then(
    () => null,
    (error: unknown) => error
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(fake?.queries.some(({ text }) => text.includes('pg_database'))).toBe(true);

  controller.abort();

  await expect(settled).resolves.toBeInstanceOf(QueryCancelledError);
  await vi.advanceTimersByTimeAsync(0);
  expect(fake?.cancel).toHaveBeenCalledOnce();
});

test('a discovery two calls wait for keeps running when one of them is cancelled', async () => {
  const gate = Promise.withResolvers<undefined>();
  const { fakes, poolFactory } = setup(async ({ text }) => {
    if (!text.includes('pg_database')) {
      return [noRowsResult];
    }
    await gate.promise;
    return [rowsResult([{ datname: 'app' }])];
  });
  const reg = registry({ poolFactory, servers: [source()] });
  const controller = new AbortController();
  const cancelled = reg.list({ signal: controller.signal }).then(
    () => null,
    (error: unknown) => error
  );
  const waiting = reg.use('app', query);
  await vi.advanceTimersByTimeAsync(0);

  controller.abort();
  await expect(cancelled).resolves.toBeInstanceOf(QueryCancelledError);
  gate.resolve(undefined);

  await expect(waiting).resolves.toEqual([]);
  expect(fakes[0]?.cancel).not.toHaveBeenCalled();
});

test('a cancelled discovery that settles after a newer one leaves no error on its server', async () => {
  const lateCancel = Promise.withResolvers<never>();
  const secondB = Promise.withResolvers<undefined>();
  const calls = new Map<string, number>();
  const poolFactory = (url: string) => {
    const host = new URL(url).hostname;
    return createFakePool(async ({ text }) => {
      if (!text.includes('pg_database')) {
        return [noRowsResult];
      }
      const call = (calls.get(host) ?? 0) + 1;
      calls.set(host, call);
      if (host === 'a' && call === 1) {
        return await lateCancel.promise;
      }
      if (host === 'b' && call === 2) {
        await secondB.promise;
      }
      return [rowsResult([{ datname: host }])];
    }).pool;
  };
  const reg = registry({
    poolFactory,
    servers: [serverAt('a', { prefix: 'a-' }), serverAt('b', { prefix: 'b-' })],
  });
  const controller = new AbortController();
  const cancelled = reg.list({ signal: controller.signal }).then(
    () => null,
    (error: unknown) => error
  );
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  await expect(cancelled).resolves.toBeInstanceOf(QueryCancelledError);

  const listing = reg.list();
  await vi.advanceTimersByTimeAsync(0);
  lateCancel.reject(databaseError('canceling statement due to user request', '57014'));
  await vi.advanceTimersByTimeAsync(0);
  secondB.resolve(undefined);

  const { servers } = await listing;
  expect(servers?.map(({ error }) => error)).toEqual([undefined, undefined]);
});

test('a cancelled discovery keeps the databases an earlier run found', async () => {
  let hanging = false;
  const { fakes, poolFactory } = setup(({ text }) => {
    const [server] = fakes;
    if (!text.includes('pg_database')) {
      return [noRowsResult];
    }
    return hanging && server ? server.hang() : [rowsResult([{ datname: 'app' }])];
  });
  const reg = registry({ poolFactory, servers: [source()] });
  await reg.list();
  hanging = true;
  const controller = new AbortController();
  const cancelled = reg.list({ signal: controller.signal }).then(
    () => null,
    (error: unknown) => error
  );
  await vi.advanceTimersByTimeAsync(0);

  controller.abort();
  await expect(cancelled).resolves.toBeInstanceOf(QueryCancelledError);
  await vi.advanceTimersByTimeAsync(0);

  expect(fakes[0]?.cancel).toHaveBeenCalledOnce();
  await expect(reg.use('app', query)).resolves.toEqual([]);
});

test('a discovery is cancelled once every call waiting for it is cancelled, and not before', async () => {
  const { fakes, poolFactory } = setup(({ text }) => {
    const [server] = fakes;
    return text.includes('pg_database') && server ? server.hang() : [noRowsResult];
  });
  const reg = registry({ poolFactory, servers: [source()] });
  const first = new AbortController();
  const second = new AbortController();
  const settled = Promise.all(
    [reg.list({ signal: first.signal }), reg.use('missing', query, { signal: second.signal })].map(
      async (call) =>
        await call.then(
          () => null,
          (error: unknown) => error
        )
    )
  );
  await vi.advanceTimersByTimeAsync(0);

  first.abort();
  await vi.advanceTimersByTimeAsync(0);
  expect(fakes[0]?.cancel).not.toHaveBeenCalled();
  second.abort();

  await expect(settled).resolves.toEqual([expect.any(QueryCancelledError), expect.any(QueryCancelledError)]);
  await vi.advanceTimersByTimeAsync(0);
  expect(fakes[0]?.cancel).toHaveBeenCalledOnce();
});

test('closeAll cancels a discovery still running', async () => {
  const { fakes, poolFactory } = setup(({ text }) => {
    const [server] = fakes;
    return text.includes('pg_database') && server ? server.hang() : [noRowsResult];
  });
  const reg = registry({ poolFactory, servers: [source()] });
  const listing = reg.list();
  await vi.advanceTimersByTimeAsync(0);

  await reg.closeAll();

  await expect(listing).resolves.toMatchObject({ servers: [{ databases: [] }] });
  expect(fakes[0]?.cancel).toHaveBeenCalledOnce();
});
