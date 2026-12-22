import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect, it as test, vi } from 'vitest';
import { z } from 'zod';

import { createServer } from '../../src/server.ts';
import { noRowsResult } from '../support/fake-pool.ts';
import { callToolText, connectClient } from '../support/mcp-client.ts';
import { createTestRegistry } from '../support/registry.ts';

const SLOW_SQL = 'SELECT pg_sleep(100)';

function setup() {
  const { registry, fakes } = createTestRegistry(['app'], {
    handler: ({ text }) => {
      const fake = fakes.get('app');
      return text === SLOW_SQL && fake ? fake.hang() : [noRowsResult];
    },
  });
  return { fakes, connect: () => connectClient(createServer(registry)) };
}

/** Waits until the client's `SLOW_SQL` call is running and returns its call id. */
async function waitUntilRunning(client: Client, fakes: ReturnType<typeof setup>['fakes']): Promise<string> {
  return await vi.waitFor(async () => {
    const [call] = z
      .tuple([z.object({ call_id: z.string(), tool: z.string(), database: z.string() })])
      .parse(JSON.parse(await callToolText(client, 'cancel_query', {})));
    expect(call).toMatchObject({ tool: 'execute_sql', database: 'app' });
    // A call cancelled before its statement reaches Postgres needs no cancel request, so wait until it has.
    expect(fakes.get('app')?.queries.map((query) => query.text)).toContain(SLOW_SQL);
    return call.call_id;
  });
}

test('cancel_query lists the running call, cancels it by id, and the call ends with Query cancelled', async () => {
  const { fakes, connect } = setup();
  const client = await connect();

  const running = client.callTool({ name: 'execute_sql', arguments: { database: 'app', sql: SLOW_SQL } });
  const callId = await waitUntilRunning(client, fakes);

  const cancelled: unknown = JSON.parse(await callToolText(client, 'cancel_query', { call_id: callId }));

  expect(cancelled).toEqual({ cancelled: true, call_id: callId });
  await expect(running).resolves.toEqual({
    content: [{ type: 'text', text: 'Error: Query cancelled' }],
    isError: true,
  });
  expect(fakes.get('app')?.cancel).toHaveBeenCalledOnce();
  expect(JSON.parse(await callToolText(client, 'cancel_query', {}))).toEqual([]);
});

test("cancel_query neither lists nor cancels another session's calls", async () => {
  const { fakes, connect } = setup();
  const owner = await connect();
  const other = await connect();

  const running = owner.callTool({ name: 'execute_sql', arguments: { database: 'app', sql: SLOW_SQL } });
  const callId = await waitUntilRunning(owner, fakes);

  expect(JSON.parse(await callToolText(other, 'cancel_query', {}))).toEqual([]);
  await expect(other.callTool({ name: 'cancel_query', arguments: { call_id: callId } })).resolves.toEqual({
    content: [{ type: 'text', text: `Error: No running call with call_id "${callId}"` }],
    isError: true,
  });
  expect(fakes.get('app')?.cancel).not.toHaveBeenCalled();

  await callToolText(owner, 'cancel_query', { call_id: callId });
  await running;
});

test('cancel_query reports an unknown call id as an error', async () => {
  const client = await setup().connect();

  const result = await client.callTool({ name: 'cancel_query', arguments: { call_id: 'nope' } });

  expect(result.isError).toBe(true);
  expect(result.content).toEqual([{ type: 'text', text: 'Error: No running call with call_id "nope"' }]);
});
