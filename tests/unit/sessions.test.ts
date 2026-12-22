import { afterEach, expect, it as test, vi } from 'vitest';

import { SessionStore } from '../../src/transports/sessions.ts';
import type { HeldResponse } from '../../src/transports/sessions.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('a session whose first response closed before it was added still closes after the idle time', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const transport = { close: vi.fn(() => Promise.resolve()) };
  const store = new SessionStore<typeof transport>({ sessionIdleMinutes: 1, maxSessions: 1 });

  store.add('s', transport, { closed: true, once: vi.fn() });
  await vi.advanceTimersByTimeAsync(60_001);

  expect(transport.close).toHaveBeenCalledOnce();
  expect(store.full).toBe(false);
});

test('a response that closes after its session was removed closes nothing later', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const transport = { close: vi.fn(() => Promise.resolve()) };
  const store = new SessionStore<typeof transport>({ sessionIdleMinutes: 1 });
  const once = vi.fn<HeldResponse['once']>();

  store.add('s', transport, { closed: false, once });
  store.remove('s');
  expect(once).toHaveBeenCalledOnce();
  once.mock.lastCall?.[1]();
  await vi.advanceTimersByTimeAsync(60_001);

  expect(transport.close).not.toHaveBeenCalled();
});
