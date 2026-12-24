import pg from 'pg';
import { vi } from 'vitest';

import { DISCARD_ALL, HYPOPG_RESET_FUNCTIONS } from '../../src/sql/session.ts';
import type { ArrayResultLike, PoolLike, QueryResultLike } from '../../src/sql/sql-driver.ts';

export interface RecordedQuery {
  text: string;
  values: readonly unknown[] | undefined;
}

type HandlerResult = QueryResultLike | ArrayResultLike;

/** A handler may return a promise to keep a statement pending, for example until the client is cancelled. */
export type QueryHandler = (query: RecordedQuery) => HandlerResult[] | Promise<HandlerResult[]>;

export function rowsResult(rows: Record<string, unknown>[]): QueryResultLike {
  const first = rows[0] ?? { id: null };
  return { rows, fields: Object.keys(first).map((name) => ({ name })) };
}

/** A result with array rows, which can express duplicate column names; only `queryArrays` accepts it. */
export function arrayRowsResult(names: string[], rows: unknown[][], typeOids: number[] = []): ArrayResultLike {
  return {
    rows,
    fields: names.map((name, index) => ({ name, dataTypeID: typeOids[index] ?? pg.types.builtins.TEXT })),
    hasResultSet: true,
  };
}

function isArrayResult(result: QueryResultLike | ArrayResultLike): result is ArrayResultLike {
  return 'hasResultSet' in result;
}

function toArrayResult(result: QueryResultLike | ArrayResultLike): ArrayResultLike {
  if (isArrayResult(result)) {
    return result;
  }
  const names = result.fields.map((field) => field.name);
  return {
    fields: result.fields.map((field) => ({ name: field.name, dataTypeID: pg.types.builtins.TEXT })),
    rows: result.rows.map((row) => names.map((name) => row[name])),
    hasResultSet: result.fields.length > 0,
  };
}

export const noRowsResult: QueryResultLike = { rows: [], fields: [] };

/** A pg.DatabaseError as Postgres reports it, for example 57014 for a cancelled or timed-out statement. */
export function databaseError(message: string, code: string): pg.DatabaseError {
  const error = new pg.DatabaseError(message, 0, 'error');
  error.code = code;
  return error;
}

export interface FakePoolOptions {
  /** The hypopg functions the session reset's lookup finds; none by default. */
  hypopgFunctions?: { nspname: string; proname: string; loaded: boolean }[];
  /** Makes the hypopg call of the session reset fail. */
  failReset?: boolean;
  /** Holds every session reset until it resolves. */
  resetGate?: Promise<unknown>;
}

/** The BEGIN a precheck shares its message with. */
const BEGIN_PREFIX = /^BEGIN[^;]*; /u;

/** The reset's hypopg call as `resetSession` (`src/sql/session.ts`) renders it; change the two together. */
const HYPOPG_CALL = /^SELECT "[^"]*"\."hypopg_/u;

/**
 * A pool that records every statement sent through its clients. The session reset that follows every call is answered
 * by the pool itself and recorded in `resets`, not `queries`; `log` holds both in send order. `cancel` is a spy; while
 * a statement from `hang` is pending, calling `cancel` rejects it with Postgres's "canceling statement due to user
 * request" (57014). For a message that opens a transaction and goes on, the handler gets what follows the BEGIN, and
 * BEGIN's own result comes first, as pg returns it.
 */
export function createFakePool(handler: QueryHandler = () => [noRowsResult], options: FakePoolOptions = {}) {
  const queries: RecordedQuery[] = [];
  const resets: RecordedQuery[] = [];
  const log: string[] = [];
  const releases: (boolean | undefined)[] = [];
  const end = vi.fn(() => Promise.resolve());
  const pendingRejects: ((error: Error) => void)[] = [];
  const cancel = vi.fn(() => {
    for (const reject of pendingRejects.splice(0)) {
      reject(databaseError('canceling statement due to user request', '57014'));
    }
    return Promise.resolve();
  });
  /** Resolves a handler result that never settles until `cancel` is called. */
  const hang = (): Promise<HandlerResult[]> =>
    new Promise((_resolve, reject) => {
      pendingRejects.push(reject);
    });
  /** The pool's own answer to a session-reset statement; undefined for any other statement. */
  const resetAnswer = (text: string): HandlerResult[] | undefined => {
    if (text === DISCARD_ALL) {
      return [noRowsResult];
    }
    if (text === HYPOPG_RESET_FUNCTIONS) {
      const found = options.hypopgFunctions ?? [];
      return [found.length > 0 ? rowsResult(found) : noRowsResult];
    }
    if (HYPOPG_CALL.test(text)) {
      if (options.failReset) {
        throw databaseError('permission denied for function hypopg_reset', '42501');
      }
      return [noRowsResult];
    }
    return undefined;
  };
  const run = async (recorded: RecordedQuery): Promise<HandlerResult[]> => {
    log.push(recorded.text);
    const isReset =
      recorded.text === DISCARD_ALL || recorded.text === HYPOPG_RESET_FUNCTIONS || HYPOPG_CALL.test(recorded.text);
    (isReset ? resets : queries).push(recorded);
    if (recorded.text === DISCARD_ALL) {
      await options.resetGate;
    }
    const afterBegin = recorded.text.replace(BEGIN_PREFIX, '');
    if (afterBegin !== recorded.text) {
      return [noRowsResult, ...(await handler({ ...recorded, text: afterBegin }))];
    }
    return resetAnswer(recorded.text) ?? (await handler(recorded));
  };
  const pool: PoolLike = {
    connect: () =>
      Promise.resolve({
        async query(text, values) {
          const results = await run({ text, values });
          return results.map((result) => {
            if (isArrayResult(result)) {
              throw new Error('The handler returned an array-rows result for a query that wants row objects');
            }
            return result;
          });
        },
        async queryArrays(text) {
          return (await run({ text, values: undefined })).map(toArrayResult);
        },
        release(destroy) {
          releases.push(destroy);
        },
        cancel,
      }),
    end,
  };
  return { pool, queries, resets, log, releases, end, cancel, hang };
}
