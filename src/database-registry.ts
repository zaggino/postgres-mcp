import { errorMessage, UsageError } from './errors.ts';
import { logLine } from './log.ts';
import * as cell from './sql/cells.ts';
import type { AccessMode, SqlDriverFactoryOptions } from './sql/driver-factory.ts';
import { getSqlDriver as defaultGetSqlDriver } from './sql/driver-factory.ts';
import type { SqlExecutor } from './sql/safe-sql.ts';
import { queryRows } from './sql/safe-sql.ts';
import type { PoolFactory } from './sql/sql-driver.ts';
import { DbConnPool, defaultPoolFactory, maskError, untilAborted } from './sql/sql-driver.ts';

/** The per-call driver options a caller of `use` chooses. */
type CallDriverOptions = Pick<SqlDriverFactoryOptions, 'signal' | 'readOnly'>;

export type UriSpec = { uri: string } | { error: string };

export interface ExplicitDatabase {
  name: string;
  source: 'cli' | 'config';
  uri: UriSpec;
}

export interface DiscoverySource {
  uri: UriSpec;
  prefix: string;
  include: string[];
  exclude: string[];
}

export interface RegistryOptions {
  accessMode: AccessMode;
  /** Minutes without a call in flight before a pool closes; 0 never closes. */
  idleMinutes: number;
  /** Seconds after which Postgres cancels a statement; 0 means no timeout. */
  statementTimeoutSeconds: number;
  /** Roles whose members' objects restricted mode trusts like a superuser's. */
  trustedRoles: readonly string[];
  databases: ExplicitDatabase[];
  servers: DiscoverySource[];
  poolFactory?: PoolFactory;
  getSqlDriver?: typeof defaultGetSqlDriver;
}

/** A database in the listing: its bare name when its pool is closed and nothing went wrong. */
export type DatabaseListing =
  | string
  | {
      database: string;
      state: 'open' | 'closed' | 'error';
      /** Seconds until an open pool closes; absent while a call is running or when pools never close. */
      idle_seconds_left?: number;
      error?: string;
      /** Why the last call could not reach the database, password-masked; absent once a call succeeds. */
      last_error?: string;
    };

export interface ServerListing {
  server: string;
  /** Absent when the server adds no prefix. */
  prefix?: string;
  error?: string;
  databases: DatabaseListing[];
}

/** The databases grouped by where they come from; a group with nothing in it is left out. */
export interface RegistryListing {
  cli?: DatabaseListing[];
  config?: DatabaseListing[];
  servers?: ServerListing[];
}

/** A database that cannot be used: unknown, misconfigured, ambiguous, or its driver cannot be created. */
export class DatabaseAccessError extends UsageError {}

const NOT_A_POSTGRES_URL = 'Server uri must be a postgres:// or postgresql:// URL';

const DEFAULT_PORT = '5432';
const DEFAULT_DATABASE = 'postgres';
const DISCOVERY_QUERY = 'SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname';
const POSTGRES_PROTOCOLS = new Set(['postgres:', 'postgresql:']);
const REGEX_METACHARACTERS = /[.+^${}()|[\]\\]/gu;

/**
 * A server URI as discovery uses it. The label is only host and port, so user names and query parameters stay out of
 * tool output; it is empty when the URI cannot be parsed.
 */
export type ResolvedServer = { uri: string; label: string } | { error: string; label: string };

/**
 * A missing port becomes 5432 and a missing database `postgres`, instead of what pg would pick (`PGPORT`, and
 * `PGDATABASE` or the user name), so a bare `postgresql://user:password@host` works. A `port` query parameter is the
 * port pg uses, so the label takes it over the URL's own.
 */
export function resolveServerUri(uri: string): ResolvedServer {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return { error: NOT_A_POSTGRES_URL, label: '' };
  }
  if (!POSTGRES_PROTOCOLS.has(url.protocol)) {
    return { error: NOT_A_POSTGRES_URL, label: url.host };
  }
  url.port ||= DEFAULT_PORT;
  if (url.pathname === '' || url.pathname === '/') {
    url.pathname = `/${DEFAULT_DATABASE}`;
  }
  const label = url.hostname ? `${url.hostname}:${url.searchParams.get('port') ?? url.port}` : '';
  return { uri: url.toString(), label };
}

/**
 * The URI of a discovered database. pg decodes the URL path with `decodeURI`, which leaves `%2F`, `%3F`, `%23`
 * and the other reserved escapes in place, so such a name would reach a different database than the one listed.
 */
function databaseUri(serverUri: string, datname: string, name: string): UriSpec {
  const path = encodeURIComponent(datname);
  if (decodeURI(path) !== datname) {
    return {
      error: `Database "${name}" cannot be used: its name contains characters a connection URL cannot carry (such as / ? # & =).`,
    };
  }
  const url = new URL(serverUri);
  url.pathname = `/${path}`;
  return { uri: url.toString() };
}

function globToRegExp(glob: string): RegExp {
  const pattern = glob
    .replaceAll(REGEX_METACHARACTERS, String.raw`\$&`)
    .replaceAll('*', '.*')
    .replaceAll('?', '.');
  return new RegExp(`^${pattern}$`, 'su');
}

/**
 * The longest idle time a timer can hold (setTimeout accepts at most 2^31 - 1 ms; larger values would fire at once).
 * It bounds both `IdlePool` here and the HTTP session timer in `src/transports/sessions.ts`.
 */
export const MAX_IDLE_MINUTES = Math.floor((2 ** 31 - 1) / 60_000);

/** A lazily created pool that closes after it has been idle with no call in flight. */
class IdlePool {
  readonly #uri: string;
  readonly #poolFactory: PoolFactory;
  readonly #idleMs: number;
  #conn: DbConnPool | null = null;
  #inFlight = 0;
  #timer: NodeJS.Timeout | null = null;
  #deadline: number | null = null;
  /** Set by `retire` while calls are in flight; called once the last one has finished and the pool has closed. */
  #onDrained: (() => void) | null = null;
  #lastError: string | null = null;

  constructor(uri: string, poolFactory: PoolFactory, idleMinutes: number) {
    this.#uri = uri;
    this.#poolFactory = poolFactory;
    this.#idleMs = idleMinutes * 60_000;
  }

  get uri(): string {
    return this.#uri;
  }

  // A pool invalidated by a connection-level failure is still held until the next call rebuilds it, and its idle timer
  // still runs, so it counts as open.
  get isOpen(): boolean {
    return Boolean(this.#conn?.pool);
  }

  /** Why the last call could not reach the database; carried from a closed pool into the next until a call reaches it. */
  get lastError(): string | null {
    return this.#conn ? this.#conn.lastError : this.#lastError;
  }

  get secondsLeft(): number | null {
    return this.#deadline === null ? null : Math.max(0, Math.ceil((this.#deadline - Date.now()) / 1000));
  }

  async use<T>(fn: (conn: DbConnPool) => Promise<T>): Promise<T> {
    this.#conn ??= new DbConnPool(this.#uri, this.#poolFactory, this.#lastError);
    const conn = this.#conn;
    this.#inFlight += 1;
    this.#clearTimer();
    try {
      return await fn(conn);
    } finally {
      this.#inFlight -= 1;
      if (this.#inFlight === 0) {
        if (this.#onDrained) {
          void this.#closeInBackground().then(this.#onDrained);
        } else {
          this.#armTimer();
        }
      }
    }
  }

  async close(): Promise<void> {
    this.#clearTimer();
    await this.#detach()?.close();
  }

  /**
   * Stop handing out this pool; it closes once its calls in flight finish. The promise settles when it has closed and
   * never rejects.
   */
  async retire(): Promise<void> {
    this.#clearTimer();
    if (this.#inFlight === 0) {
      await this.#closeInBackground();
      return;
    }
    const { promise, resolve } = Promise.withResolvers<undefined>();
    this.#onDrained = () => {
      resolve(undefined);
    };
    await promise;
  }

  // A call arriving while the old pool is ending gets a fresh DbConnPool instead of the closing one.
  #detach(): DbConnPool | null {
    const conn = this.#conn;
    this.#conn = null;
    if (conn) {
      this.#lastError = conn.lastError;
    }
    return conn;
  }

  /** Never rejects: a close failure is logged. */
  async #closeInBackground(): Promise<void> {
    try {
      await this.#detach()?.close();
    } catch (error) {
      logLine(`Error closing idle connection pool: ${errorMessage(error)}`);
    }
  }

  #clearTimer(): void {
    if (this.#timer) {
      clearTimeout(this.#timer);
    }
    this.#timer = null;
    this.#deadline = null;
  }

  #armTimer(): void {
    if (this.#idleMs <= 0) {
      return;
    }
    this.#deadline = Date.now() + this.#idleMs;
    const timer = setTimeout(() => {
      this.#timer = null;
      this.#deadline = null;
      void this.#closeInBackground();
    }, this.#idleMs);
    timer.unref();
    this.#timer = timer;
  }
}

interface SourceState {
  source: DiscoverySource;
  label: string;
  /** The URI discovery connects with and its pool; null when the server URI is unusable, which `error` then says. */
  target: { uri: string; pool: IdlePool } | null;
  /** Whether a discovered database name passes the source's include and exclude globs. */
  matches: (datname: string) => boolean;
  /** Discovered database name to its URI (or why it cannot be used), from the last successful run. */
  found: Map<string, UriSpec>;
  error: string | null;
}

/** One discovery shared by every caller that asks while it runs; aborted once all of them have cancelled. */
interface DiscoveryRun {
  promise: Promise<void>;
  controller: AbortController;
  waiters: number;
}

interface CatalogEntry {
  source: 'cli' | 'config' | 'server';
  uri: UriSpec;
}

function createMatcher({ include, exclude }: DiscoverySource): (datname: string) => boolean {
  const included = include.map((glob) => globToRegExp(glob));
  const excluded = exclude.map((glob) => globToRegExp(glob));
  return (datname) => included.some((re) => re.test(datname)) && !excluded.some((re) => re.test(datname));
}

function poolState(pool: IdlePool | undefined): 'open' | 'closed' {
  return pool?.isOpen ? 'open' : 'closed';
}

export class DatabaseRegistry {
  readonly accessMode: AccessMode;
  readonly statementTimeoutSeconds: number;
  readonly #trustedRoles: readonly string[];
  readonly #idleMinutes: number;
  readonly #poolFactory: PoolFactory;
  readonly #getSqlDriver: typeof defaultGetSqlDriver;
  readonly #explicit: readonly ExplicitDatabase[];
  readonly #pools = new Map<string, IdlePool>();
  /** Pools taken out of service while a call was still running; shutdown closes them too. */
  readonly #retired = new Set<IdlePool>();
  readonly #sources: SourceState[];
  /** Aborted by `closeAll`: cancels every call in flight and every later one, so shutdown need not wait for them. */
  readonly #closing = new AbortController();
  #catalog: Map<string, CatalogEntry>;
  #discovery: DiscoveryRun | null = null;

  constructor(options: RegistryOptions) {
    this.accessMode = options.accessMode;
    this.statementTimeoutSeconds = options.statementTimeoutSeconds;
    this.#trustedRoles = options.trustedRoles;
    this.#idleMinutes = options.idleMinutes;
    this.#poolFactory = options.poolFactory ?? defaultPoolFactory;
    this.#getSqlDriver = options.getSqlDriver ?? defaultGetSqlDriver;
    this.#explicit = options.databases;
    this.#sources = options.servers.map((source) => this.#sourceState(source));
    this.#catalog = this.#buildCatalog();
  }

  #sourceState(source: DiscoverySource): SourceState {
    const server: ResolvedServer =
      'error' in source.uri ? { ...source.uri, label: '' } : resolveServerUri(source.uri.uri);
    const state = { source, label: server.label, matches: createMatcher(source), found: new Map<string, UriSpec>() };
    return 'error' in server
      ? { ...state, target: null, error: server.error }
      : {
          ...state,
          target: { uri: server.uri, pool: new IdlePool(server.uri, this.#poolFactory, this.#idleMinutes) },
          error: null,
        };
  }

  describe(): { explicit: string[]; serverCount: number; prefixed: boolean } {
    return {
      explicit: this.#explicit.map(({ name }) => name),
      serverCount: this.#sources.length,
      prefixed: this.#sources.some(({ source }) => source.prefix !== ''),
    };
  }

  async use<T>(
    name: string,
    fn: (sqlDriver: SqlExecutor) => Promise<T>,
    { signal, readOnly }: CallDriverOptions = {}
  ): Promise<T> {
    let entry = this.#catalog.get(name);
    if (!entry && this.#sources.length > 0) {
      await this.#discover(signal);
      entry = this.#catalog.get(name);
    }
    if (!entry) {
      throw new DatabaseAccessError(
        `Unknown database "${name}". Call list_databases to see the available databases.${this.#discoveryFailures()}`
      );
    }
    if ('error' in entry.uri) {
      throw new DatabaseAccessError(entry.uri.error);
    }

    const { uri } = entry.uri;
    let pool = this.#pools.get(name);
    if (!pool) {
      pool = new IdlePool(uri, this.#poolFactory, this.#idleMinutes);
      this.#pools.set(name, pool);
    }
    const callSignal = signal ? AbortSignal.any([signal, this.#closing.signal]) : this.#closing.signal;
    return await pool.use((conn) => fn(this.#createDriver(conn, uri, { signal: callSignal, readOnly })));
  }

  /** Why discovery may have missed a name: the servers whose last run failed. */
  #discoveryFailures(): string {
    const failures = this.#sources.flatMap(({ source, label, error }) =>
      error ? [`${label || source.prefix}: ${error}`] : []
    );
    return failures.length > 0 ? ` Discovery failed on ${failures.join('; ')}.` : '';
  }

  #createDriver(conn: DbConnPool, uri: string, { signal, readOnly }: CallDriverOptions = {}): SqlExecutor {
    try {
      return this.#getSqlDriver(this.accessMode, conn, {
        signal,
        statementTimeoutSeconds: this.statementTimeoutSeconds,
        trustedRoles: this.#trustedRoles,
        readOnly,
      });
    } catch (error) {
      throw new DatabaseAccessError(maskError(error, uri), { cause: error });
    }
  }

  async list({ signal }: { signal?: AbortSignal } = {}): Promise<RegistryListing> {
    await this.#discover(signal);

    const listing: RegistryListing = {};
    for (const group of ['cli', 'config'] as const) {
      const databases = this.#listDatabases((_name, { source }) => source === group);
      if (databases.length > 0) {
        listing[group] = databases;
      }
    }
    if (this.#sources.length > 0) {
      listing.servers = this.#sources.map(({ source, label, found, error }): ServerListing => ({
        server: label,
        ...(source.prefix && { prefix: source.prefix }),
        ...(error && { error }),
        databases: this.#listDatabases((name, entry) => entry.source === 'server' && found.has(name)),
      }));
    }
    return listing;
  }

  /** The listing entries of the catalog databases `keep` selects, sorted by name. */
  #listDatabases(keep: (name: string, entry: CatalogEntry) => boolean): DatabaseListing[] {
    return [...this.#catalog]
      .filter(([name, entry]) => keep(name, entry))
      .toSorted(([a], [b]) => (a < b ? -1 : Number(a > b)))
      .map(([name, { uri }]) => {
        const pool = this.#pools.get(name);
        const state = 'error' in uri ? 'error' : poolState(pool);
        const lastError = pool?.lastError;
        if (state === 'closed' && !lastError) {
          return name;
        }
        const secondsLeft = pool?.isOpen ? pool.secondsLeft : null;
        return {
          database: name,
          state,
          ...(secondsLeft !== null && { idle_seconds_left: secondsLeft }),
          ...('error' in uri && { error: uri.error }),
          ...(lastError && { last_error: lastError }),
        };
      });
  }

  /**
   * Cancels every call in flight, then closes every pool. The registry is unusable afterwards: each later call is
   * cancelled before it sends anything.
   */
  async closeAll(): Promise<void> {
    this.#closing.abort();
    const pools = [
      ...this.#pools.values(),
      ...this.#retired,
      ...this.#sources.flatMap(({ target }) => (target ? [target.pool] : [])),
    ];
    await Promise.all(pools.map((pool) => pool.close()));
  }

  /** The name catalog from the explicit databases and the last discovery results. */
  #buildCatalog(): Map<string, CatalogEntry> {
    const catalog = new Map<string, CatalogEntry>();
    for (const { found } of this.#sources) {
      for (const [name, uri] of found) {
        if (catalog.has(name)) {
          const error = `Database "${name}" is found on more than one server; set a distinct "prefix" on the servers in the config file.`;
          catalog.set(name, { source: 'server', uri: { error } });
        } else {
          catalog.set(name, { source: 'server', uri });
        }
      }
    }
    for (const { name, source, uri } of this.#explicit) {
      catalog.set(name, {
        source,
        uri: 'error' in uri ? { error: `Database "${name}": ${uri.error}` } : uri,
      });
    }
    return catalog;
  }

  /** A name that vanished, became an error, or moved to another database must not reuse its old connection. */
  #retireStalePools(): void {
    for (const [name, pool] of this.#pools) {
      const entry = this.#catalog.get(name);
      if (!entry || 'error' in entry.uri || entry.uri.uri !== pool.uri) {
        this.#pools.delete(name);
        this.#retired.add(pool);
        void pool.retire().then(() => this.#retired.delete(pool));
      }
    }
  }

  /**
   * Joins the running discovery, or starts one. A caller whose `signal` aborts stops waiting at once; the run's
   * queries are cancelled only when no caller waits for it any more. A caller without a signal never stops waiting.
   */
  async #discover(signal?: AbortSignal): Promise<void> {
    let run = this.#discovery;
    if (!run || run.controller.signal.aborted) {
      const controller = new AbortController();
      const promise = this.#discoverAll(AbortSignal.any([controller.signal, this.#closing.signal])).finally(() => {
        if (this.#discovery?.controller === controller) {
          this.#discovery = null;
        }
      });
      run = { promise, controller, waiters: 0 };
      this.#discovery = run;
    }
    run.waiters += 1;
    try {
      await untilAborted(run.promise, signal);
    } catch (error) {
      if (signal?.aborted) {
        run.waiters -= 1;
        if (run.waiters === 0) {
          run.controller.abort();
        }
      }
      throw error;
    }
  }

  async #discoverAll(signal: AbortSignal): Promise<void> {
    await Promise.all(this.#sources.map((state) => this.#discoverSource(state, signal)));
    this.#catalog = this.#buildCatalog();
    this.#retireStalePools();
  }

  async #discoverSource(state: SourceState, signal: AbortSignal): Promise<void> {
    const { source, target } = state;
    if (!target) {
      return;
    }
    const { uri: serverUri, pool } = target;

    try {
      const rows = await pool.use((conn) =>
        queryRows(this.#createDriver(conn, serverUri, { signal }), DISCOVERY_QUERY)
      );

      const found = new Map<string, UriSpec>();
      for (const row of rows) {
        const datname = cell.text(row, 'datname');
        if (!state.matches(datname)) {
          continue;
        }
        const name = `${source.prefix}${datname}`;
        found.set(name, databaseUri(serverUri, datname, name));
      }
      state.found = found;
      state.error = null;
    } catch (error) {
      // A cancelled run may settle after a newer run has written this state, so it leaves the state alone.
      if (signal.aborted) {
        return;
      }
      // The previous result stays usable; only this source reports the failure.
      state.error = maskError(error, serverUri);
    }
  }
}
