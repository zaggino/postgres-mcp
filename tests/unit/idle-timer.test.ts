import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { IdleTimer } from '../../src/idle-timer.ts';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('the idle time starts when the last of several overlapping holds ends', async () => {
  const onIdle = vi.fn<() => void>();
  const timer = new IdleTimer(1, onIdle);

  timer.hold();
  timer.hold();
  timer.release();
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(onIdle).not.toHaveBeenCalled();

  timer.release();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(onIdle).toHaveBeenCalledOnce();
});

test('a stopped timer does not start again when a hold ends', async () => {
  const onIdle = vi.fn<() => void>();
  const timer = new IdleTimer(1, onIdle);

  timer.hold();
  timer.stop();
  timer.release();
  await vi.advanceTimersByTimeAsync(60_000);

  expect(onIdle).not.toHaveBeenCalled();
});

test('a pending timer does not keep the process alive', () => {
  const setTimer = vi.spyOn(globalThis, 'setTimeout');
  const timer = new IdleTimer(1, vi.fn<() => void>());

  timer.hold();
  timer.release();

  expect(setTimer).toHaveBeenCalledOnce();
  expect(setTimer.mock.results[0]?.value).toSatisfy((pending: NodeJS.Timeout) => !pending.hasRef());
});
