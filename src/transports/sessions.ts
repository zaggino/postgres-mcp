import type { ServerResponse } from 'node:http';

import { errorMessage } from '../errors.ts';
import { IdleTimer } from '../idle-timer.ts';
import { log } from '../log.ts';

export const DEFAULT_MAX_SESSIONS = 100;
export const DEFAULT_SESSION_IDLE_MINUTES = 30;

/** The part of a response the store needs: whether it has closed, and its close event. */
export type HeldResponse = Pick<ServerResponse, 'closed' | 'once'>;

interface SessionEntry<T> {
  /** Held once for each request being served for the session. */
  idle: IdleTimer;
  transport: T;
}

/** Closes a session's transport; a failure is logged, never thrown. */
function closeTransport(id: string, transport: { close: () => Promise<void> }): Promise<void> {
  return transport.close().catch((error: unknown) => {
    log('ERROR', `Error closing session ${id}: ${errorMessage(error)}`);
  });
}

/**
 * The open sessions of an HTTP transport: the session cap and one `IdleTimer` per session, held by each request in
 * flight, which closes the session after `sessionIdleMinutes`.
 */
export class SessionStore<T extends { close: () => Promise<void> }> {
  readonly #entries = new Map<string, SessionEntry<T>>();
  readonly #idleMinutes: number;
  readonly #maxSessions: number;

  constructor(options: { maxSessions?: number; sessionIdleMinutes?: number }) {
    this.#maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.#idleMinutes = options.sessionIdleMinutes ?? DEFAULT_SESSION_IDLE_MINUTES;
  }

  get full(): boolean {
    return this.#entries.size >= this.#maxSessions;
  }

  /** Starts tracking a session, held until `res` closes; after that it is closed if it stays idle. */
  add(id: string, transport: T, res: HeldResponse): void {
    const idle = new IdleTimer(this.#idleMinutes, () => {
      log('INFO', `Closing session ${id} after ${this.#idleMinutes} idle minute(s)`);
      this.close(id, transport);
    });
    const entry: SessionEntry<T> = { transport, idle };
    this.#entries.set(id, entry);
    this.#hold(entry, res);
  }

  /** The session's transport, held until `res` closes; undefined for an unknown id. */
  acquire(id: string, res: HeldResponse): T | undefined {
    const entry = this.#entries.get(id);
    if (entry) {
      this.#hold(entry, res);
    }
    return entry?.transport;
  }

  /**
   * Keeps the session's idle timer stopped until the response closes. A response that closed already (the client
   * left while its body was read) ends the hold at once, or its session would never become idle.
   */
  #hold({ idle }: SessionEntry<T>, res: HeldResponse): void {
    idle.hold();
    const release = () => {
      idle.release();
    };
    if (res.closed) {
      release();
      return;
    }
    res.once('close', release);
  }

  remove(id: string): void {
    const entry = this.#entries.get(id);
    if (entry) {
      entry.idle.stop();
      this.#entries.delete(id);
    }
  }

  /** Removes the session and closes its transport, logging a failure to close. */
  close(id: string, transport: T): void {
    this.remove(id);
    void closeTransport(id, transport);
  }

  async closeAll(): Promise<void> {
    const entries = [...this.#entries.entries()];
    for (const [id] of entries) {
      this.remove(id);
    }
    await Promise.all(entries.map(([id, { transport }]) => closeTransport(id, transport)));
  }
}
