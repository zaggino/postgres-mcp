import { readFileSync } from 'node:fs';
import { constants as osConstants } from 'node:os';

import { exitOnCliError, HELP, parseCli } from './cli.ts';
import { resolveConfig } from './config.ts';
import { DatabaseRegistry } from './database-registry.ts';
import { errorMessage } from './errors.ts';
import { log } from './log.ts';
import { createServer } from './server.ts';
import type { AccessMode } from './sql/driver-factory.ts';
import type { Transports } from './transports/index.ts';
import { defaultTransports } from './transports/index.ts';
import type { HttpServerOptions } from './transports/request-guard.ts';
import { LOOPBACK_HOSTS } from './transports/request-guard.ts';

/** How long shutdown waits for the pools to close after cancelling the calls in flight. */
export const SHUTDOWN_TIMEOUT_MS = 5000;

const SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

/** The shutdown of one registry, created by `main`. */
export interface Shutdown {
  /**
   * Cancels the calls in flight, closes the pools (at most `SHUTDOWN_TIMEOUT_MS`) and exits. A later call while it runs
   * is ignored, so a client that closes stdin and then sends SIGTERM does not cut off the cancel requests; only a
   * second SIGINT (Ctrl+C) exits at once.
   */
  readonly run: (signal?: NodeJS.Signals) => Promise<void>;
  /** Routes SIGTERM, SIGINT and SIGHUP to `run`. */
  readonly installSignalHandlers: () => void;
  readonly removeSignalHandlers: () => void;
}

async function closeRegistry(registry: DatabaseRegistry): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      resolve('timeout');
    }, SHUTDOWN_TIMEOUT_MS);
  });
  try {
    const outcome = await Promise.race([registry.closeAll().then(() => 'closed' as const), timedOut]);
    if (outcome === 'timeout') {
      log('WARNING', `Database connections did not close within ${SHUTDOWN_TIMEOUT_MS / 1000} s; exiting anyway`);
    } else {
      log('INFO', 'Closed database connections');
    }
  } catch (error) {
    log('ERROR', `Error closing database connections: ${errorMessage(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

export function createShutdown(registry: DatabaseRegistry): Shutdown {
  let inProgress = false;
  const run = async (signal?: NodeJS.Signals): Promise<void> => {
    if (inProgress) {
      if (signal === 'SIGINT') {
        log('WARNING', 'Forcing immediate exit');
        process.exit(1);
      }
      log('INFO', `Already shutting down; ignoring ${signal ?? 'client exit'}`);
      return;
    }
    inProgress = true;
    if (signal) {
      log('INFO', `Received exit signal ${signal}`);
    }
    await closeRegistry(registry);
    process.exit(signal ? 128 + (osConstants.signals[signal] ?? 0) : 0);
  };
  const handler = (signal: NodeJS.Signals) => {
    void run(signal);
  };
  return {
    run,
    installSignalHandlers() {
      for (const signal of SHUTDOWN_SIGNALS) {
        process.on(signal, handler);
      }
    },
    removeSignalHandlers() {
      for (const signal of SHUTDOWN_SIGNALS) {
        process.off(signal, handler);
      }
    },
  };
}

function warnIfExposed(http: HttpServerOptions, accessMode: AccessMode): void {
  if (!LOOPBACK_HOSTS.has(http.host)) {
    const hostChecks = http.allowedHosts === 'any' ? ' Host checks are disabled by --allowed-hosts=*.' : '';
    log(
      'WARNING',
      `Listening on ${http.host}: the server is reachable from the network with no authentication.${hostChecks} Anyone who can connect can run queries in ${accessMode.toUpperCase()} mode.`
    );
  }
}

/**
 * Starts the server. The signal handlers it installs stay until the returned `Shutdown`'s `removeSignalHandlers` is
 * called; a caller that runs `main` more than once (tests) removes them.
 */
export async function main(argv: string[], transports: Transports = defaultTransports): Promise<Shutdown> {
  const options = exitOnCliError(() => parseCli(argv));
  if (options === null) {
    process.stdout.write(HELP);
    process.exit(0);
  }

  const resolved = exitOnCliError(() => resolveConfig(options, process.env, (path) => readFileSync(path, 'utf-8')));

  const registry = new DatabaseRegistry(resolved);
  const { accessMode } = registry;
  log(
    'INFO',
    `Starting PostgreSQL MCP Server in ${accessMode.toUpperCase()} mode with ${resolved.databases.length} configured database(s) and ${resolved.servers.length} server(s)`
  );

  const shutdown = createShutdown(registry);
  shutdown.installSignalHandlers();

  const factory = () => createServer(registry);
  const { transport } = options;
  if (transport === 'stdio') {
    await transports.stdio(factory, () => {
      void shutdown.run();
    });
    return shutdown;
  }

  warnIfExposed(options.http, accessMode);
  await transports[transport](factory, options.http);
  return shutdown;
}
