import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { DatabaseRegistry } from '../../src/database-registry.ts';
import type { Shutdown } from '../../src/main.ts';
import { createShutdown, main, SHUTDOWN_TIMEOUT_MS } from '../../src/main.ts';
import { AccessMode } from '../../src/sql/driver-factory.ts';
import { stubTransports } from '../support/transports.ts';

const started: Shutdown[] = [];

function emptyRegistry(): DatabaseRegistry {
  return new DatabaseRegistry({
    accessMode: AccessMode.UNRESTRICTED,
    idleMinutes: 0,
    statementTimeoutSeconds: 0,
    trustedRoles: [],
    databases: [],
    servers: [],
  });
}

function stubExit() {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- process.exit returns never; the stub must return so shutdown can finish
  return vi.spyOn(process, 'exit').mockReturnValue(undefined as never);
}

beforeEach(() => {
  vi.stubEnv('MCP_APP_DATABASE_URI', 'postgresql://user:password@localhost/db');
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
});

afterEach(() => {
  for (const shutdown of started.splice(0)) {
    shutdown.removeSignalHandlers();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

test('shutdown on SIGTERM closes the registry and exits with 143', async () => {
  const registry = emptyRegistry();
  const closeAll = vi.spyOn(registry, 'closeAll');
  const exit = stubExit();

  await createShutdown(registry).run('SIGTERM');

  expect(closeAll).toHaveBeenCalledOnce();
  expect(exit).toHaveBeenCalledWith(143);
});

test('shutdown exits after the time limit when the pools do not close', async () => {
  vi.useFakeTimers();
  const registry = emptyRegistry();
  vi.spyOn(registry, 'closeAll').mockReturnValue(new Promise(() => {}));
  const exit = stubExit();

  const running = createShutdown(registry).run();
  await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS - 1);
  expect(exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await running;

  expect(exit).toHaveBeenCalledWith(0);
});

test('a SIGTERM while shutdown is closing the pools does not exit early', async () => {
  const registry = emptyRegistry();
  const { promise: closed, resolve: finishClose } = Promise.withResolvers<undefined>();
  vi.spyOn(registry, 'closeAll').mockReturnValue(closed);
  const exit = stubExit();
  const shutdown = createShutdown(registry);

  const running = shutdown.run();
  await shutdown.run('SIGTERM');
  expect(exit).not.toHaveBeenCalled();
  finishClose(undefined);
  await running;

  expect(exit).toHaveBeenCalledExactlyOnceWith(0);
});

test('a second SIGINT while shutdown is closing the pools exits at once with 1', async () => {
  const registry = emptyRegistry();
  vi.spyOn(registry, 'closeAll').mockReturnValue(new Promise(() => {}));
  const exit = stubExit();
  const shutdown = createShutdown(registry);

  void shutdown.run('SIGINT');
  await shutdown.run('SIGINT');

  expect(exit).toHaveBeenCalledWith(1);
});

test('SIGHUP after main closes the registry and exits with 129', async () => {
  const closeAll = vi.spyOn(DatabaseRegistry.prototype, 'closeAll');
  const exit = stubExit();
  started.push(await main(['--database=app'], stubTransports()));

  process.emit('SIGHUP', 'SIGHUP');

  await vi.waitFor(() => {
    expect(exit).toHaveBeenCalledWith(129);
  });
  expect(closeAll).toHaveBeenCalledOnce();
});

test('the stdio client going away closes the registry main created and exits with 0', async () => {
  const transports = stubTransports();
  const closeAll = vi.spyOn(DatabaseRegistry.prototype, 'closeAll');
  const exit = stubExit();

  started.push(await main(['--database=app'], transports));
  const onClientGone = transports.stdio.mock.calls[0]?.[1];
  if (!onClientGone) {
    throw new Error('stdio was not called');
  }
  onClientGone();

  await vi.waitFor(() => {
    expect(exit).toHaveBeenCalledWith(0);
  });
  expect(closeAll).toHaveBeenCalledOnce();
});
