import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import pg from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';

import { DatabaseRegistry } from '../../src/database-registry.ts';
import { createServer } from '../../src/server.ts';
import { AccessMode } from '../../src/sql/driver-factory.ts';
import { connectClient } from '../support/mcp-client.ts';
import { describeWithPostgres } from '../support/postgres.ts';

const DATABASE = 'restricted_session_defaults';

function resultText(raw: unknown): string {
  const { content, isError } = CallToolResultSchema.parse(raw);
  const [item] = content;
  if (item?.type !== 'text' || isError === true) {
    throw new Error(`Expected a successful text result, got ${JSON.stringify(raw)}`);
  }
  return item.text;
}

describeWithPostgres('restricted mode session defaults', ({ connectionString }) => {
  let admin: pg.Pool | undefined;
  let registry: DatabaseRegistry | undefined;
  let client: Client | undefined;

  beforeAll(async () => {
    try {
      admin = new pg.Pool({ connectionString: connectionString() });
      await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
      await admin.query(`CREATE DATABASE ${DATABASE}`);
      // A database default that makes the server read SQL differently from the validator's parse.
      await admin.query(`ALTER DATABASE ${DATABASE} SET standard_conforming_strings = off`);

      const uri = new URL(connectionString());
      uri.pathname = `/${DATABASE}`;
      registry = new DatabaseRegistry({
        accessMode: AccessMode.RESTRICTED,
        idleMinutes: 0,
        statementTimeoutSeconds: 30,
        databases: [{ name: 'app', source: 'cli', uri: { uri: uri.toString() } }],
        servers: [],
      });
      client = await connectClient(createServer(registry));
    } catch (error) {
      await cleanUp();
      throw error;
    }
  });

  async function cleanUp(): Promise<void> {
    await client?.close();
    await registry?.closeAll();
    await admin?.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin?.end();
  }

  afterAll(cleanUp);

  async function executeSql(sql: string): Promise<string> {
    if (!client) {
      throw new Error('Client was not set up');
    }
    return resultText(await client.callTool({ name: 'execute_sql', arguments: { database: 'app', sql } }));
  }

  test('reads a backslash in a string literal as the validator does when the database turns standard_conforming_strings off', async () => {
    // With the setting off Postgres reads backslash-b as a backspace, so a call without the setting returns "a" + U+0008.
    await expect(executeSql(String.raw`SELECT 'a\b' AS v`)).resolves.toBe(String.raw`[{"v":"a\\b"}]`);
  });
});
