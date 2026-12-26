import net from 'node:net';
import tls from 'node:tls';

import pg from 'pg';

import { errorMessage } from '../errors.ts';
import { log } from '../log.ts';
import type { QueuedPool } from './connection-queue.ts';
import { PoolClosedError, queuedPool } from './connection-queue.ts';
import { inferParameterTypes, StatementRefusedError } from './parameter-types.ts';
import type { SessionOptions } from './session.ts';
import { HypopgPresence, resetSession, sessionSettings } from './session.ts';
import { customTypes } from './type-parsers.ts';

const URL_PREFIX = /^(?<scheme>[a-zA-Z][a-zA-Z0-9+.-]*):\/\/(?<netloc>[^/?#]*)/u;
const EMBEDDED_URL = /(?<head>postgres(?:ql)?:\/\/[^:]+:)(?<password>[^@]+)(?<tail>@[^/\s]+)/gu;
const PASSWORD_PARAM = /(?<key>password=)(?<value>[^\s&;"']+)/giu;
const DSN_SINGLE_QUOTE = /(?<key>password\s*=\s*')(?<value>[^']+)(?<end>')/giu;
const DSN_DOUBLE_QUOTE = /(?<key>password\s*=\s*")(?<value>[^"]+)(?<end>")/giu;

/** One result row, keyed by column name, with values as pg's type parsers produce them. */
export type Row = Record<string, unknown>;

/** The last statement's result: column names, then rows. */
export interface ResultSet {
  columns: readonly string[];
  rows: Row[];
}

/** One column of a Table: its name and its Postgres type OID. */
export interface TableColumn {
  name: string;
  typeOid: number;
}

/** The last statement's result with rows as arrays, so duplicate column names keep every value. */
export interface Table {
  columns: readonly TableColumn[];
  rows: unknown[][];
  /** Whether the statement returned a result set, which can have no columns (`SELECT FROM t`). */
  hasResultSet: boolean;
}

export interface ArrayResultLike {
  fields: readonly { name: string; dataTypeID: number }[];
  rows: unknown[][];
  /** Whether Postgres sent a result set, which `fields` and `rows` cannot show for one with no columns and no rows. */
  hasResultSet: boolean;
}

export interface QueryResultLike {
  fields: readonly { name: string }[];
  rows: Row[];
}

export interface ClientLike {
  /** One result per statement; a single statement yields a one-element array. */
  query: (text: string, values?: readonly unknown[]) => Promise<QueryResultLike[]>;
  /** Like `query` without parameters, with each row as an array of values in column order. */
  queryArrays: (text: string) => Promise<ArrayResultLike[]>;
  release: (destroy?: boolean) => void;
  /** Asks Postgres to cancel whatever this client's backend is running. Never rejects. */
  cancel: () => Promise<void>;
}

/** A pool as a PoolFactory makes it; DbConnPool puts queuedPool in front of it. */
export interface PoolLike {
  connect: () => Promise<ClientLike>;
  end: () => Promise<void>;
}

export type PoolFactory = (connectionString: string) => PoolLike;

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new QueryCancelledError();
  }
}

/**
 * Waits for `promise` unless `signal` aborts first, in which case it rejects with QueryCancelledError. For work other
 * callers may still wait for (the shared connection attempt, a discovery run): `promise` keeps running.
 */
export async function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) {
    return await promise;
  }
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => {
    aborted.reject(new QueryCancelledError());
  };
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    return await Promise.race([promise, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * SQLSTATEs Postgres reports with FATAL severity. pg exposes only the localized severity, so these codes keep the
 * check working under a non-English lc_messages: connection exceptions (08), authorization (28), too many
 * connections (53300), and admin shutdown, crash shutdown and cannot-connect-now (57P01-57P03).
 */
const CONNECTION_SQLSTATE = /^(?:08|28|53300$|57P0[1-3]$)/u;

/**
 * Whether Postgres rejected the statement on a connection that stays usable: a pg.DatabaseError that is neither
 * FATAL/PANIC nor one of the connection-ending SQLSTATEs.
 */
export function isStatementError(error: unknown): error is pg.DatabaseError {
  return (
    error instanceof pg.DatabaseError &&
    error.severity !== 'FATAL' &&
    error.severity !== 'PANIC' &&
    !CONNECTION_SQLSTATE.test(error.code ?? '')
  );
}

/**
 * SQLSTATEs of a statement error that says nothing about the query: lack of resources (53), a cancel or a timeout the
 * server did not set itself (57014), a system error (58) and a lock timeout (55P03).
 */
const TRANSIENT_SQLSTATE = /^(?:53|57|58|55P03$)/u;

/** Whether Postgres rejected the statement because of what it says, so sending it again would fail the same way. */
export function isStatementRejection(error: unknown): error is pg.DatabaseError {
  return isStatementError(error) && !TRANSIENT_SQLSTATE.test(error.code ?? '');
}

/** Raised when the caller's AbortSignal cancelled the statement. Deliberately not a pg.DatabaseError. */
export class QueryCancelledError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('Query cancelled', options);
    this.name = 'QueryCancelledError';
  }
}

/** A refusal by our own checks before or instead of running the statement; the connection is fine. */
export class CallRefusedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CallRefusedError';
  }
}

/** Whether Postgres or restricted mode refused the statement because of what it says, and no interruption ended it. */
export function isRefusal(error: unknown): boolean {
  return error instanceof CallRefusedError || error instanceof StatementRefusedError || isStatementRejection(error);
}

/** Raised when Postgres aborted the statement for exceeding statement_timeout. */
export class QueryTimeoutError extends Error {
  readonly seconds: number;

  constructor(seconds: number, { cause }: { cause?: unknown } = {}) {
    super(
      `Query execution timed out after ${seconds} seconds. Consider simplifying your query or increasing the timeout.`,
      {
        cause,
      }
    );
    this.name = 'QueryTimeoutError';
    this.seconds = seconds;
  }
}

/** The timeout error as upstream words it in restricted mode. */
export class RestrictedQueryTimeoutError extends QueryTimeoutError {
  constructor(seconds: number, options?: { cause?: unknown }) {
    super(seconds, options);
    this.message = `Query execution timed out after ${seconds} seconds in restricted mode. Consider simplifying your query or increasing the timeout.`;
    this.name = 'RestrictedQueryTimeoutError';
  }
}

export function obfuscatePassword(text: string | null | undefined): string | null | undefined {
  if (text === null || text === undefined) {
    return text;
  }
  if (!text) {
    return text;
  }

  // Proper URL: scheme://[user[:password]@]host...
  const urlMatch = URL_PREFIX.exec(text);
  if (urlMatch) {
    const netloc = urlMatch.groups?.netloc ?? '';
    const at = netloc.lastIndexOf('@');
    if (at !== -1) {
      const userinfo = netloc.slice(0, at);
      const colon = userinfo.indexOf(':');
      const password = colon === -1 ? '' : userinfo.slice(colon + 1);
      if (password) {
        const obfuscatedNetloc = netloc.replaceAll(password, '****');
        const prefix = `${urlMatch.groups?.scheme ?? ''}://`;
        return `${prefix}${obfuscatedNetloc}${text.slice(prefix.length + netloc.length)}`;
      }
    }
  }

  return maskPasswordPatterns(text);
}

/** The pattern-based half of obfuscatePassword: embedded URLs, `password=` parameters and quoted DSN passwords. */
function maskPasswordPatterns(text: string): string {
  // Connection strings embedded in other text: postgres://user:password@host
  let result = text.replaceAll(EMBEDDED_URL, '$<head>****$<tail>');
  // password=xxx
  result = result.replaceAll(PASSWORD_PARAM, '$<key>****');
  // DSN with single quotes
  result = result.replaceAll(DSN_SINGLE_QUOTE, '$<key>****$<end>');
  // DSN with double quotes
  result = result.replaceAll(DSN_DOUBLE_QUOTE, '$<key>****$<end>');
  return result;
}

/**
 * Every password pattern masked. obfuscatePassword (kept as upstream wrote it) masks only the userinfo of text that
 * starts with a URL and skips the patterns for the rest, so they run again on its result.
 */
function maskSecrets(text: string): string {
  return maskPasswordPatterns(obfuscatePassword(text) ?? '');
}

/**
 * An error message with any password masked. An echo of `uri` itself is replaced as a whole first, because the
 * pattern-based masking can miss a password containing `@` or other unusual characters. The replacement is a callback
 * so `$&` and the like in the URI are inserted literally rather than read as replacement patterns.
 */
export function maskError(error: unknown, uri: string | undefined): string {
  const message = errorMessage(error);
  if (!uri) {
    return maskSecrets(message);
  }
  const masked = maskSecrets(uri);
  return maskSecrets(message.replaceAll(uri, () => masked));
}

const CANCEL_REQUEST_CODE = 80_877_102;
const SSL_REQUEST_CODE = 80_877_103;
/** How long a cancel exchange may take in all, so a blackholed or slow host cannot hold its socket. */
const CANCEL_TIMEOUT_MS = 5000;
const APPLICATION_NAME = 'postgres-mcp';
/** How long a call waits for a free client when all of the pool's connections are busy. */
const POOL_WAIT_TIMEOUT_MS = 30_000;
/** Connections per database pool; queuedPool admits as many checkouts, so pg-pool itself never queues. */
const POOL_MAX = 5;
/**
 * How long opening one new connection may take, so an unreachable database fails fast. pg-pool applies
 * `connectionTimeoutMillis` to its own queue as well, which queuedPool keeps empty, so here it bounds only the open.
 */
const CONNECT_TIMEOUT_MS = 10_000;

/**
 * The database a connection URL names, decoded in full; undefined when it names none or its path cannot be decoded. The
 * path of a `socket:` URL is the socket's, and pg accepts any other scheme.
 */
function databaseName({ protocol, pathname }: URL): string | undefined {
  if (protocol === 'socket:') {
    return undefined;
  }
  try {
    return decodeURIComponent(pathname.slice(1)) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * A pg client class that connects to the database `name`. pg decodes the name in a connection string with `decodeURI`,
 * which leaves `%2F`, `%3F`, `%23` and the other reserved escapes, and ignores a `database` option beside the string.
 * So pg parses the string, and the name is set afterwards.
 */
function clientOfDatabase(name: string): new (config?: pg.ClientConfig) => pg.Client {
  return class extends pg.Client {
    /** The startup message takes the name from here. The field is missing from @types/pg. */
    declare connectionParameters: { database: string };

    constructor(config?: pg.ClientConfig) {
      super(config);
      this.connectionParameters.database = name;
      this.database = name;
    }
  };
}

/**
 * Pool config for a connection string. pg lets a connection string's own parameters override config fields but
 * lets config.application_name beat PGAPPNAME, so the default is set only when neither the URI nor PGAPPNAME has one.
 */
export function poolConfig(connectionString: string, env: NodeJS.ProcessEnv = process.env): pg.PoolConfig {
  // Like pg, this accepts an empty host after credentials, which URL refuses. Any other string that is no URL is left
  // to pg, and an application_name in it still overrides ours.
  const url = URL.parse(connectionString) ?? URL.parse(connectionString.replace('@/', '@localhost/'));
  const database = url && databaseName(url);
  return {
    connectionString,
    max: POOL_MAX,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    types: customTypes,
    ...(url?.searchParams.has('application_name') || env.PGAPPNAME ? {} : { application_name: APPLICATION_NAME }),
    ...(database && { Client: clientOfDatabase(database) }),
  };
}

/** What a CancelRequest needs from a connection: where its backend is, its key, and how the connection was encrypted. */
export interface CancelTarget {
  host: string;
  port: number;
  processID: number;
  secretKey: number;
  /** The connection's TLS settings as pg holds them: `false` for none, `true` for defaults, or tls.connect options. */
  ssl: boolean | tls.ConnectionOptions;
  sslNegotiation: 'postgres' | 'direct';
}

/** The cancel target of a pg client, or undefined (logged) while the backend has not sent its key data. */
function cancelTarget(client: pg.PoolClient): CancelTarget | undefined {
  // processID, secretKey and sslNegotiation are set on the client at runtime but missing from @types/pg, and ssl is
  // typed boolean though it holds the TLS options object, so they are read through this one narrow view.
  const backend: object = client;
  if (
    !('processID' in backend) ||
    !('secretKey' in backend) ||
    typeof backend.processID !== 'number' ||
    typeof backend.secretKey !== 'number'
  ) {
    log('WARNING', 'Cannot cancel query: backend key unavailable');
    return undefined;
  }
  const ssl = 'ssl' in backend ? backend.ssl : false;
  const direct = 'sslNegotiation' in backend && backend.sslNegotiation === 'direct';
  return {
    host: client.host,
    port: client.port,
    processID: backend.processID,
    secretKey: backend.secretKey,
    // pg encrypts on any truthy ssl, a string left over from a connection string included.
    ssl: typeof ssl === 'object' && ssl !== null ? ssl : Boolean(ssl),
    sslNegotiation: direct ? 'direct' : 'postgres',
  };
}

function cancelRequestMessage({ processID, secretKey }: CancelTarget): Buffer {
  const message = Buffer.alloc(16);
  message.writeInt32BE(16, 0);
  message.writeInt32BE(CANCEL_REQUEST_CODE, 4);
  message.writeInt32BE(processID, 8);
  message.writeInt32BE(secretKey, 12);
  return message;
}

function sslRequestMessage(): Buffer {
  const message = Buffer.alloc(8);
  message.writeInt32BE(8, 0);
  message.writeInt32BE(SSL_REQUEST_CODE, 4);
  return message;
}

/** The tls.connect options pg's own TLS upgrade uses for this target, so the cancel connection is verified the same way. */
function cancelTlsOptions({ host, ssl }: CancelTarget): tls.ConnectionOptions {
  const options: tls.ConnectionOptions = { host };
  if (typeof ssl === 'object') {
    Object.assign(options, ssl);
    // pg makes `key` non-enumerable so it never shows up in logs; Object.assign skips it.
    if ('key' in ssl) {
      options.key = ssl.key;
    }
  }
  // SNI must not be an IP address (RFC 6066, section 3).
  if (net.isIP(host) === 0) {
    options.servername = host;
  }
  return options;
}

/**
 * Sends a protocol CancelRequest for a backend on a fresh connection; resolves once it closes and never rejects. A TLS
 * connection's request goes over TLS with the same settings, so its backend key is never sent in the clear; when that
 * fails the request is not sent. A Unix socket, which Postgres never encrypts, and a plain connection send it as is.
 */
export function sendCancelRequest(target: CancelTarget): Promise<void> {
  const message = cancelRequestMessage(target);
  const { host, port, ssl } = target;
  return new Promise<void>((resolve) => {
    /** The outermost socket of the exchange: the TCP socket, then the TLS socket wrapping it. */
    let live: net.Socket | undefined;
    let failed = false;
    // A deadline for the whole exchange, so neither a blackholed host nor one that trickles bytes can hold the socket.
    const deadline = setTimeout(() => {
      live?.destroy();
    }, CANCEL_TIMEOUT_MS);
    const finish = (): void => {
      clearTimeout(deadline);
      resolve();
    };
    const fail = (error: unknown): void => {
      if (!failed) {
        failed = true;
        log('WARNING', `Error sending cancel request: ${errorMessage(error)}`);
      }
      live?.destroy();
      finish();
    };
    const watch = <S extends net.Socket>(socket: S): S => {
      live = socket;
      socket.on('error', fail);
      socket.once('close', finish);
      return socket;
    };
    const sendOverTls = (options: tls.ConnectionOptions): void => {
      try {
        const socket = watch(tls.connect(options));
        socket.once('secureConnect', () => {
          socket.end(message);
        });
      } catch (error) {
        fail(error);
      }
    };

    if (host.startsWith('/') || !ssl) {
      const socket = watch(host.startsWith('/') ? net.connect(`${host}/.s.PGSQL.${port}`) : net.connect(port, host));
      socket.once('connect', () => {
        socket.end(message);
      });
      return;
    }
    const options = cancelTlsOptions(target);
    if (target.sslNegotiation === 'direct') {
      sendOverTls({ ...options, port, ALPNProtocols: ['postgresql'] });
      return;
    }
    const socket = watch(net.connect(port, host));
    socket.once('connect', () => {
      socket.write(sslRequestMessage());
    });
    socket.once('data', (data) => {
      // The whole reply must be `S`: bytes after it would reach the TLS layer unauthenticated.
      if (data.toString('latin1') !== 'S') {
        log('WARNING', 'Cannot cancel query: the server refused TLS for the cancel request');
        socket.destroy();
        return;
      }
      sendOverTls({ ...options, socket });
    });
  });
}

/**
 * pg reports no result set and an empty one without columns alike, except in the private `_prebuiltEmptyResultObject`,
 * which stays null unless Postgres sent a RowDescription. Columns or rows count on their own, so only empty results
 * without columns depend on it.
 */
function arrayResult(result: pg.QueryArrayResult): ArrayResultLike {
  const { fields, rows } = result;
  return {
    fields,
    rows,
    hasResultSet:
      fields.length > 0 ||
      rows.length > 0 ||
      ('_prebuiltEmptyResultObject' in result && Boolean(result._prebuiltEmptyResultObject)),
  };
}

function pgPool(config: pg.PoolConfig): PoolLike {
  const pool = new pg.Pool(config);
  pool.on('error', (error) => {
    log('WARNING', `Idle connection pool error: ${error.message}`);
  });
  return {
    async connect() {
      const client = await pool.connect();
      return {
        async query(text, values) {
          const result: pg.QueryResult | pg.QueryResult[] = values
            ? await client.query(text, [...values])
            : await client.query(text);
          return Array.isArray(result) ? result : [result];
        },
        async queryArrays(text) {
          const result: pg.QueryArrayResult | pg.QueryArrayResult[] = await client.query({
            text,
            rowMode: 'array',
          });
          return (Array.isArray(result) ? result : [result]).map(arrayResult);
        },
        release(destroy) {
          client.release(destroy);
        },
        async cancel() {
          const target = cancelTarget(client);
          if (!target) {
            return;
          }
          try {
            await sendCancelRequest(target);
          } catch (error) {
            log('WARNING', `Error cancelling query: ${errorMessage(error)}`);
          }
        },
      };
    },
    end: () => pool.end(),
  };
}

/** A factory for real pg pools; `connectTimeoutMs` bounds opening each connection. */
export function createPoolFactory(connectTimeoutMs = CONNECT_TIMEOUT_MS): PoolFactory {
  return (connectionString) => pgPool({ ...poolConfig(connectionString), connectionTimeoutMillis: connectTimeoutMs });
}

export const defaultPoolFactory: PoolFactory = createPoolFactory();

/** A single statement run before a call's own query, and the check of its rows that refuses the call by throwing. */
export interface Precheck {
  query: string;
  check: (rows: Row[]) => void;
}

/** Per-call options of the `QueryExecutor` execute methods. */
export interface QueryOptions {
  /**
   * Sets `standard_conforming_strings = on` and puts `pg_catalog` first on `search_path` in the session before the
   * call's transaction, so the server reads literals and resolves bare function names the way the restricted-mode
   * validator assumes; restricted mode sets it. A timeout of such a call is reported as a RestrictedQueryTimeoutError.
   */
  restrictedSession?: boolean;
  /**
   * Opens the call's transaction READ ONLY, with `standard_conforming_strings = on` in the session, even when the
   * driver is not read-only.
   */
  readOnly?: boolean;
  /**
   * A query run on the call's connection inside its transaction before the call's query. `check` gets its rows and
   * throws to refuse the call; a refusal should be a `CallRefusedError`, which leaves the connection usable.
   */
  precheck?: Precheck;
  /**
   * Runs the query without opening a transaction, for a statement Postgres refuses inside one; `SqlDriver.executeTable`
   * honours it. A read-only driver or call ignores it, because its READ ONLY transaction is what keeps it from writing.
   */
  autocommit?: boolean;
}

/** Per-call options of `transaction`; its `precheck` runs in the message that opens the transaction, before the body. */
export type TransactionOptions = Pick<QueryOptions, 'restrictedSession' | 'readOnly' | 'precheck'>;

/** Per-call options of `parameterTypes`. */
export type ParameterTypesOptions = Pick<QueryOptions, 'restrictedSession' | 'precheck'>;

/** Runs queries; what a transaction body gets. */
export interface QueryExecutor {
  /** The connection pool behind the executor, when it has one; keys per-connection caches. */
  readonly pool?: DbConnPool;
  /** The last statement's columns and rows. */
  executeResultSet: (query: string, params?: readonly unknown[] | null, options?: QueryOptions) => Promise<ResultSet>;
  /** Like executeResultSet without parameters, with rows as arrays so duplicate column names keep every value. */
  executeTable: (query: string, options?: QueryOptions) => Promise<Table>;
}

/** What tools get: a QueryExecutor that can also open a transaction. What SafeSqlDriver wraps; a SqlDriver satisfies it. */
export interface SqlExecutor extends QueryExecutor {
  /** Runs `fn` in one transaction; its queries share the connection, statement timeout and cancellation. A throw rolls back. */
  transaction: <R>(fn: (tx: QueryExecutor) => Promise<R>, options?: TransactionOptions) => Promise<R>;
  /** The type OIDs Postgres infers for `$1..$n` of the one statement `query`, in order. */
  parameterTypes: (query: string, options?: ParameterTypesOptions) => Promise<number[]>;
}

/**
 * The key of a per-connection cache: the executor's pool; an executor without a pool is its own key. Read it after
 * the first query too: a driver built from a URL creates its pool lazily.
 */
export function poolCacheKey(executor: QueryExecutor): DbConnPool | QueryExecutor {
  return executor.pool ?? executor;
}

/** What executeWithClient needs. */
interface ExecutionOptions extends SessionOptions {
  precheck: Precheck | undefined;
  /** Opens no transaction; never set together with `readOnly`. */
  autocommit: boolean;
  signal: AbortSignal | undefined;
}

interface ErrorContext {
  statementTimeoutSeconds: number;
  restrictedSession: boolean;
  signal: AbortSignal | undefined;
  /** Whether the body, a precheck sent with BEGIN included, ran: a 57014 before it is never reported as a timeout. */
  bodyStarted: boolean;
}

/** An error the client threw, and performance.now() just before the statement that threw it was sent. */
interface ClientFailure {
  error: unknown;
  sentAt: number;
}

/**
 * The error the call fails with. `failure` is the part of `error`'s cause chain the client threw, if any: only that
 * can be a timeout, a body's own error passes through.
 */
function mapExecutionError(error: unknown, failure: ClientFailure | undefined, context: ErrorContext): unknown {
  const { statementTimeoutSeconds, restrictedSession, signal, bodyStarted } = context;
  if (signal?.aborted) {
    return new QueryCancelledError({ cause: error });
  }
  // A 57014 is a timeout only when the statement ran at least the timeout; any other cancel (e.g. pg_cancel_backend
  // from elsewhere) passes through. Compared by elapsed time, not message text, so it is locale-independent.
  if (
    statementTimeoutSeconds > 0 &&
    bodyStarted &&
    failure !== undefined &&
    failure.error instanceof pg.DatabaseError &&
    failure.error.code === '57014' &&
    performance.now() - failure.sentAt >= statementTimeoutSeconds * 1000
  ) {
    log('ERROR', `Query execution timed out after ${statementTimeoutSeconds} seconds`);
    const Timeout = restrictedSession ? RestrictedQueryTimeoutError : QueryTimeoutError;
    return new Timeout(statementTimeoutSeconds, { cause: failure.error });
  }
  return error;
}

/** SQL that names hypopg or could install it. */
const NAMES_HYPOPG = /hypopg|extension/iu;

/**
 * Wraps a checked-out client and remembers every error it throws with when its statement was sent, so a failure can
 * be traced to the client and a timeout measured per statement, as Postgres applies statement_timeout. It also
 * remembers whether a statement named hypopg, for the session reset.
 */
class RecordingClient implements ClientLike {
  readonly #client: ClientLike;
  readonly #thrown = new WeakMap<object, number>();
  #namedHypopg = false;

  constructor(client: ClientLike) {
    this.#client = client;
  }

  /** Whether a statement sent so far names hypopg or an extension. */
  get namedHypopg(): boolean {
    return this.#namedHypopg;
  }

  query(text: string, values?: readonly unknown[]): Promise<QueryResultLike[]> {
    return this.#record(text, () =>
      values !== undefined && values.length > 0 ? this.#client.query(text, values) : this.#client.query(text)
    );
  }

  queryArrays(text: string): Promise<ArrayResultLike[]> {
    return this.#record(text, () => this.#client.queryArrays(text));
  }

  release(destroy?: boolean): void {
    this.#client.release(destroy);
  }

  cancel(): Promise<void> {
    return this.#client.cancel();
  }

  /** The first error in `error`'s cause chain (itself included) that the client threw, or undefined. */
  clientCause(error: unknown): ClientFailure | undefined {
    const seen = new Set<object>();
    let current = error;
    while (typeof current === 'object' && current !== null && !seen.has(current)) {
      const sentAt = this.#thrown.get(current);
      if (sentAt !== undefined) {
        return { error: current, sentAt };
      }
      seen.add(current);
      current = 'cause' in current ? current.cause : undefined;
    }
    return undefined;
  }

  async #record<T>(text: string, send: () => Promise<T>): Promise<T> {
    this.#namedHypopg ||= NAMES_HYPOPG.test(text);
    const sentAt = performance.now();
    try {
      return await send();
    } catch (error) {
      if (typeof error === 'object' && error !== null) {
        this.#thrown.set(error, sentAt);
      }
      throw error;
    }
  }
}

async function runUserQuery<R>(
  client: ClientLike,
  run: (client: ClientLike) => Promise<R>,
  { signal, autocommit }: Pick<ExecutionOptions, 'signal' | 'autocommit'>,
  onSend: () => void
): Promise<R> {
  throwIfCancelled(signal);
  const onAbort = () => {
    void client.cancel();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    onSend();
    const result = await run(client);
    // A cancel request sent as the query finished can still land on the backend's next statement, so a
    // cancelled call fails here and its connection is destroyed instead of returning to the pool. Without a
    // transaction to roll back the statement has taken effect, so its result stands; executeWithClient destroys the
    // connection.
    if (!autocommit) {
      throwIfCancelled(signal);
    }
    return result;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/** The statements that open and close a call's transaction: a read-only one is rolled back. */
function transactionStatements(readOnly: boolean): { begin: string; end: string } {
  return readOnly ? { begin: 'BEGIN TRANSACTION READ ONLY', end: 'ROLLBACK' } : { begin: 'BEGIN', end: 'COMMIT' };
}

/** Refuses the call unless `result`, the precheck's, passes its check. */
function requirePassed(precheck: Precheck, result: QueryResultLike | undefined): void {
  if (!result) {
    // Failing closed: no result is not the same as a passed check.
    throw new CallRefusedError('The precheck query returned no result');
  }
  precheck.check(result.rows);
}

/** Resets the client's session, then releases the client, or destroys it when the reset failed. */
async function resetAndRelease(client: RecordingClient, hypopg: HypopgPresence): Promise<void> {
  const reset = await resetSession(client, hypopg, client.namedHypopg);
  client.release(!reset);
}

/**
 * Runs `run` (the body of a transaction) in its own transaction, or in none for `autocommit`, on a checked-out client,
 * then resets the session and releases the client: every connection going back to the pool is reset. The call does not
 * wait for that: `onReset` gets its promise, which settles once the client is released. The client is destroyed instead
 * if the connection may be unusable or still holds the call's session state: a connection-level failure, a failed
 * ROLLBACK, a failed session reset, or a cancel after the statement was sent (a late cancel request could hit the
 * backend's next statement). It marks the pool: reachable once the database answered, invalid after a connection-level
 * failure, untouched after a cancel.
 */
async function executeWithClient<R>(
  checkedOut: ClientLike,
  conn: DbConnPool,
  run: (client: ClientLike) => Promise<R>,
  options: ExecutionOptions,
  onReset: (reset: Promise<void>) => void
): Promise<R> {
  const { readOnly, autocommit, statementTimeoutSeconds, restrictedSession, signal, precheck } = options;
  const client = new RecordingClient(checkedOut);
  const settings = sessionSettings(options);
  const { begin, end } = transactionStatements(readOnly);
  // node-postgres runs in autocommit, so a transaction is opened explicitly
  // for every query to keep the closing COMMIT/ROLLBACK meaningful.
  let transactionStarted = false;
  let bodyStarted = false;
  let reusable = true;
  try {
    if (settings.length > 0) {
      await client.query(settings.join('; '));
    }

    if (!autocommit && !precheck) {
      await client.query(begin);
      transactionStarted = true;
    }

    const checkAndRun = async (c: ClientLike): Promise<R> => {
      if (precheck) {
        // One message with BEGIN saves a round trip. Its result is read by position, because BEGIN has one too.
        transactionStarted = !autocommit;
        const results = await c.query(autocommit ? precheck.query : `${begin}; ${precheck.query}`);
        requirePassed(precheck, results[autocommit ? 0 : 1]);
        throwIfCancelled(signal);
      }
      return await run(c);
    };
    const result = await runUserQuery(client, checkAndRun, options, () => {
      bodyStarted = true;
    });

    if (autocommit) {
      reusable = signal?.aborted !== true;
    } else {
      await client.query(end);
      transactionStarted = false;
    }

    conn.markReachable();
    return result;
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        reusable = false;
        log('ERROR', `Error rolling back transaction: ${errorMessage(rollbackError)}`);
      }
    }
    const failure = client.clientCause(error);
    // Judged on the client's error: a cancel can mask a connection that died under BEGIN. A non-Postgres error counts
    // as lost too, because it is unclear whether the connection survived it.
    const lost = failure !== undefined && !isStatementError(failure.error);
    const expected = !lost && (signal?.aborted === true || isRefusal(error));
    log(expected ? 'WARNING' : 'ERROR', `Error executing query: ${errorMessage(error)}`);
    const thrown = mapExecutionError(error, failure, {
      statementTimeoutSeconds,
      restrictedSession,
      signal,
      bodyStarted,
    });
    const cancelled = thrown instanceof QueryCancelledError;
    if (lost || (cancelled && bodyStarted)) {
      reusable = false;
    }
    if (!cancelled) {
      if (lost) {
        conn.markInvalid(failure.error);
      } else {
        conn.markReachable();
      }
    }
    throw thrown;
  } finally {
    // A destroyed connection takes its session state with it, so only a connection going back to the pool is reset.
    if (reusable) {
      onReset(resetAndRelease(client, conn.hypopg));
    } else {
      client.release(true);
    }
  }
}

/** Database connection manager wrapping a node-postgres pool. */
export class DbConnPool {
  connectionUrl: string | undefined;
  /** What the session resets of this pool's connections know about hypopg. */
  readonly hypopg = new HypopgPresence();
  #pool: QueuedPool | null = null;
  #isValid = false;
  #lastError: string | null;
  readonly #poolFactory: PoolFactory;
  #connecting: Promise<QueuedPool> | null = null;

  /** `lastError` carries over the error of a pool this one replaces, until a call reaches the database. */
  constructor(connectionUrl?: string, poolFactory: PoolFactory = defaultPoolFactory, lastError: string | null = null) {
    this.connectionUrl = connectionUrl;
    this.#poolFactory = poolFactory;
    this.#lastError = lastError;
  }

  /** The current pool, or null before the first connection and after a failed or closed one. */
  get pool(): QueuedPool | null {
    return this.#pool;
  }

  /** Whether the pool connected and no connection-level failure has invalidated it since. */
  get isValid(): boolean {
    return this.#isValid;
  }

  /** Why the last call could not reach the database, password-masked; null once a call reaches it. */
  get lastError(): string | null {
    return this.#lastError;
  }

  poolConnect(connectionUrl?: string): Promise<QueuedPool> {
    if (this.#pool && this.#isValid) {
      return Promise.resolve(this.#pool);
    }
    // Concurrent callers share one connection attempt.
    if (this.#connecting) {
      return this.#connecting;
    }
    const attempt = this.#connect(connectionUrl).finally(() => {
      if (this.#connecting === attempt) {
        this.#connecting = null;
      }
    });
    this.#connecting = attempt;
    return attempt;
  }

  async #connect(connectionUrl?: string): Promise<QueuedPool> {
    // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- an empty URL falls back to the stored one, as upstream's `or` does
    const url = connectionUrl || this.connectionUrl;
    this.connectionUrl = url;
    if (!url) {
      const error = new Error('Database connection URL not provided');
      this.markInvalid(error);
      throw error;
    }

    // pool.end() waits for every checked-out client, so the old pool is
    // detached and ended in the background instead of blocking the rebuild.
    const stale = this.#pool;
    this.#pool = null;
    this.#isValid = false;
    if (stale) {
      stale.end().catch((error: unknown) => {
        log('ERROR', `Error closing connection pool: ${errorMessage(error)}`);
      });
    }

    try {
      const pool = queuedPool(this.#poolFactory(url), POOL_MAX, POOL_WAIT_TIMEOUT_MS);
      this.#pool = pool;

      const client = await pool.connect();
      try {
        await client.query('SELECT 1');
      } finally {
        client.release();
      }

      this.#isValid = true;
      this.markReachable();
      return pool;
    } catch (error) {
      this.markInvalid(error);
      const message = this.#lastError ?? '';
      await this.close();
      throw new Error(`Connection attempt failed: ${message}`, {
        cause: error,
      });
    }
  }

  async close(): Promise<void> {
    if (this.#pool) {
      try {
        await this.#pool.end();
      } catch (error) {
        log('ERROR', `Error closing connection pool: ${errorMessage(error)}`);
      } finally {
        this.#pool = null;
        this.#isValid = false;
      }
    }
  }

  /** Invalidates the pool after a connection-level failure, so the next call reconnects. */
  markInvalid(error: unknown): void {
    this.#isValid = false;
    this.recordError(error);
  }

  /** Records a connection-level failure, password-masked, without invalidating the pool. */
  recordError(error: unknown): void {
    this.#lastError = maskError(error, this.connectionUrl);
  }

  /** Clears the recorded error once a call has reached the database. */
  markReachable(): void {
    this.#lastError = null;
  }
}

export interface SqlDriverOptions {
  conn?: DbConnPool;
  engineUrl?: string;
  /** Cancels the running statement in Postgres and fails later queries at once. */
  signal?: AbortSignal;
  /** Server-side statement_timeout per query; 0 or undefined means none. */
  statementTimeoutSeconds?: number;
  /** Runs every statement in a READ ONLY transaction. */
  readOnly?: boolean;
}

/**
 * An executor bound to one checked-out client, so its queries run inside the call's transaction, and the one place a
 * query's last result is shaped. The transaction already decides read-only and the call already set the session, so
 * `restrictedSession` and `readOnly` are ignored and `precheck` runs before the query.
 */
class ClientExecutor implements QueryExecutor {
  readonly pool: DbConnPool;
  readonly #client: ClientLike;
  readonly #signal: AbortSignal | undefined;

  constructor(client: ClientLike, pool: DbConnPool, signal: AbortSignal | undefined) {
    this.#client = client;
    this.pool = pool;
    this.#signal = signal;
  }

  /** Sends a query through the client and returns the last result. */
  async #send<T>(options: QueryOptions, send: () => Promise<T[]>): Promise<T | undefined> {
    const { precheck } = options;
    // A cancel request that landed between two queries of the body hit nothing, so the next query must not be sent.
    throwIfCancelled(this.#signal);
    if (precheck) {
      requirePassed(precheck, (await this.#client.query(precheck.query)).at(-1));
    }
    throwIfCancelled(this.#signal);
    return (await send()).at(-1);
  }

  async executeResultSet(
    query: string,
    params: readonly unknown[] | null = null,
    options: QueryOptions = {}
  ): Promise<ResultSet> {
    const last = await this.#send(options, () =>
      params && params.length > 0 ? this.#client.query(query, params) : this.#client.query(query)
    );
    return {
      columns: last ? last.fields.map((field) => field.name) : [],
      rows: last ? last.rows : [],
    };
  }

  async executeTable(query: string, options: QueryOptions = {}): Promise<Table> {
    const last = await this.#send(options, () => this.#client.queryArrays(query));
    return {
      columns: last ? last.fields.map((field) => ({ name: field.name, typeOid: field.dataTypeID })) : [],
      rows: last ? last.rows : [],
      hasResultSet: last?.hasResultSet ?? false,
    };
  }
}

/** Adapter that runs queries through a DbConnPool and returns row objects. */
export class SqlDriver implements SqlExecutor {
  conn?: DbConnPool;
  readonly engineUrl: string | undefined;
  readonly signal: AbortSignal | undefined;
  readonly statementTimeoutSeconds: number;
  readonly readOnly: boolean;
  /**
   * The session reset after this driver's last query. The next query waits for it, because it would otherwise find the
   * connection still checked out and open another, which costs more than the reset.
   */
  #reset: Promise<void> | undefined;

  constructor({ conn, engineUrl, signal, statementTimeoutSeconds, readOnly }: SqlDriverOptions) {
    this.signal = signal;
    this.readOnly = readOnly ?? false;
    this.statementTimeoutSeconds = statementTimeoutSeconds ?? 0;
    if (conn) {
      this.conn = conn;
    } else if (engineUrl) {
      this.engineUrl = engineUrl;
    } else {
      throw new Error('Either conn or engineUrl must be provided');
    }
  }

  connect(): DbConnPool {
    if (this.conn) {
      return this.conn;
    }
    if (this.engineUrl) {
      this.conn = new DbConnPool(this.engineUrl);
      return this.conn;
    }
    throw new Error('Connection not established. Either conn or engineUrl must be provided');
  }

  get pool(): DbConnPool | undefined {
    return this.conn;
  }

  async executeResultSet(
    query: string,
    params?: readonly unknown[] | null,
    options: QueryOptions = {}
  ): Promise<ResultSet> {
    return await this.transaction((tx) => tx.executeResultSet(query, params), options);
  }

  /** Like executeResultSet without parameters, with rows as arrays so duplicate column names keep every value. */
  async executeTable(query: string, options: QueryOptions = {}): Promise<Table> {
    return await this.#run((tx) => tx.executeTable(query), options);
  }

  async transaction<R>(
    fn: (tx: QueryExecutor) => Promise<R>,
    { restrictedSession, readOnly, precheck }: TransactionOptions = {}
  ): Promise<R> {
    // Picked one by one: a caller's wider QueryOptions could carry `autocommit`, which would drop the transaction.
    return await this.#run(fn, { restrictedSession, readOnly, precheck });
  }

  async parameterTypes(query: string, options: ParameterTypesOptions = {}): Promise<number[]> {
    return await inferParameterTypes(this, query, options);
  }

  async #run<R>(
    fn: (tx: QueryExecutor) => Promise<R>,
    options: TransactionOptions & Pick<QueryOptions, 'autocommit'>
  ): Promise<R> {
    const readOnly = this.readOnly || options.readOnly === true;
    // Checking before connecting avoids opening a connection for a call that is already cancelled.
    throwIfCancelled(this.signal);
    if (this.#reset) {
      await untilAborted(this.#reset, this.signal);
    }
    const conn = this.conn ?? this.connect();
    const client = await this.#checkout(conn);
    return await executeWithClient(
      client,
      conn,
      (c) => fn(new ClientExecutor(c, conn, this.signal)),
      {
        restrictedSession: options.restrictedSession ?? false,
        readOnly,
        autocommit: options.autocommit === true && !readOnly,
        precheck: options.precheck,
        statementTimeoutSeconds: this.statementTimeoutSeconds,
        signal: this.signal,
      },
      (reset) => {
        this.#reset = reset;
      }
    );
  }

  /**
   * A client from the connection's pool, or QueryCancelledError as soon as the call is cancelled; the pool's queue
   * owns giving up the wait and releasing a client that arrives late. A failed connection attempt has already
   * invalidated and closed the pool and recorded its error. A checkout failure (credentials, too many connections, a
   * full pool) is recorded but does not invalidate the pool: pg retries new connections itself, and rebuilding a busy
   * pool would only open more connections. A pool closed under a waiting checkout was rebuilt after a failure already
   * recorded, so that is not recorded again. The failure can be a pg.DatabaseError, so it is rewrapped to keep it from
   * passing as the statement's own error, which the tool result reports without isError.
   */
  async #checkout(conn: DbConnPool): Promise<ClientLike> {
    const pool = await untilAborted(conn.poolConnect(), this.signal);
    try {
      return await pool.connect(this.signal);
    } catch (error) {
      if (this.signal?.aborted) {
        throw new QueryCancelledError({ cause: error });
      }
      if (!(error instanceof PoolClosedError)) {
        conn.recordError(error);
      }
      throw new Error(maskError(error, conn.connectionUrl), { cause: error });
    }
  }
}
