/** The longest idle time a timer can hold: setTimeout accepts at most 2^31 - 1 ms, and a larger value fires at once. */
export const MAX_IDLE_MINUTES = Math.floor((2 ** 31 - 1) / 60_000);

/**
 * Calls `onIdle` once nothing has held the timer for `idleMinutes`; 0 minutes means never. The pending timer does not
 * keep the process alive.
 */
export class IdleTimer {
  readonly #idleMs: number;
  readonly #onIdle: () => void;
  #holds = 0;
  #stopped = false;
  #timer: NodeJS.Timeout | undefined;
  #deadline: number | null = null;

  constructor(idleMinutes: number, onIdle: () => void) {
    this.#idleMs = idleMinutes * 60_000;
    this.#onIdle = onIdle;
  }

  get busy(): boolean {
    return this.#holds > 0;
  }

  /** Whole seconds until `onIdle`; null while no timer is pending. */
  get secondsLeft(): number | null {
    return this.#deadline === null ? null : Math.max(0, Math.ceil((this.#deadline - Date.now()) / 1000));
  }

  hold(): void {
    this.#holds += 1;
    this.#cancel();
  }

  /** Ends one `hold`; the idle time starts when the last one ends. */
  release(): void {
    this.#holds -= 1;
    if (this.#holds === 0) {
      this.#arm();
    }
  }

  /** Ends the timer for good: `onIdle` is not called any more, whichever holds end later. */
  stop(): void {
    this.#stopped = true;
    this.#cancel();
  }

  #cancel(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#deadline = null;
  }

  #arm(): void {
    if (this.#stopped || this.#idleMs <= 0) {
      return;
    }
    this.#deadline = Date.now() + this.#idleMs;
    this.#timer = setTimeout(() => {
      this.#cancel();
      this.#onIdle();
    }, this.#idleMs);
    this.#timer.unref();
  }
}
