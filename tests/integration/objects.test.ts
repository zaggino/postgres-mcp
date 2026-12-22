import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import pg from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';

import { DatabaseRegistry } from '../../src/database-registry.ts';
import { createServer } from '../../src/server.ts';
import { AccessMode } from '../../src/sql/driver-factory.ts';
import { connectClient } from '../support/mcp-client.ts';
import { describeWithPostgres } from '../support/postgres.ts';

const ROLE = 'objects_lister';

/** The JSON text of a successful tool result. */
function toolJson(raw: unknown): unknown {
  const { content, isError } = CallToolResultSchema.parse(raw);
  const [item] = content;
  if (item?.type !== 'text' || isError === true) {
    throw new Error(`Expected a successful text result, got ${JSON.stringify(raw)}`);
  }
  return JSON.parse(item.text);
}

describeWithPostgres('object listings', ({ connectionString, major }) => {
  let admin: pg.Pool | undefined;
  let registry: DatabaseRegistry | undefined;
  let client: Client | undefined;

  async function call(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!client) {
      throw new Error('Client was not set up');
    }
    return toolJson(await client.callTool({ name, arguments: { database: 'app', ...args } }));
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: connectionString() });
    await admin.query('DROP SCHEMA IF EXISTS inv CASCADE');
    await admin.query(`DROP ROLE IF EXISTS ${ROLE}`);
    await admin.query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${ROLE}'`);
    await admin.query(`
      CREATE SCHEMA inv;
      CREATE DOMAIN inv.required_int AS int NOT NULL;
      CREATE TABLE inv.hidden (
        id serial PRIMARY KEY,
        code varchar(12) NOT NULL DEFAULT 'x',
        tags text[],
        a int CHECK (a > 0), b int,
        r inv.required_int,
        CONSTRAINT hidden_ab_key UNIQUE (b, a)
      );
      CREATE TABLE inv.readable (id int);
      GRANT SELECT ON inv.readable TO ${ROLE};
      CREATE TABLE inv.granted (id int);
      GRANT ALL ON inv.granted TO ${ROLE};
      CREATE TABLE inv.partial (id int, secret text, note text);
      GRANT SELECT (id) ON inv.partial TO ${ROLE};
      GRANT INSERT (note), UPDATE (note), REFERENCES (note) ON inv.partial TO ${ROLE};
      CREATE VIEW inv.v AS SELECT id FROM inv.hidden;
    `);

    // The role holds no privilege on the schema or on inv.hidden, so information_schema showed it nothing there.
    const uri = new URL(connectionString());
    uri.username = ROLE;
    uri.password = ROLE;
    registry = new DatabaseRegistry({
      accessMode: AccessMode.RESTRICTED,
      idleMinutes: 0,
      statementTimeoutSeconds: 30,
      trustedRoles: [],
      databases: [{ name: 'app', source: 'cli', uri: { uri: uri.toString() } }],
      servers: [],
    });
    client = await connectClient(createServer(registry));
  });

  afterAll(async () => {
    await client?.close();
    await registry?.closeAll();
    await admin?.query('DROP SCHEMA IF EXISTS inv CASCADE');
    await admin?.query(`DROP ROLE IF EXISTS ${ROLE}`);
    await admin?.end();
  });

  test('list_schemas lists a schema the role has no privilege on, with no privileges', async () => {
    const schemas = await call('list_schemas', {});

    expect(schemas).toContainEqual({
      schema_name: 'inv',
      schema_owner: 'postgres',
      schema_type: 'User Schema',
      privileges: [],
    });
  });

  test('list_objects lists tables with the privileges the role holds on each', async () => {
    const tables = await call('list_objects', { schema_name: 'inv', object_type: 'table' });

    const all = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
    expect(tables).toEqual([
      {
        schema: 'inv',
        name: 'granted',
        type: 'BASE TABLE',
        privileges: major >= 17 ? [...all, 'MAINTAIN'] : all,
        column_privileges: [],
      },
      { schema: 'inv', name: 'hidden', type: 'BASE TABLE', privileges: [], column_privileges: [] },
      {
        schema: 'inv',
        name: 'partial',
        type: 'BASE TABLE',
        privileges: [],
        column_privileges: ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'],
      },
      { schema: 'inv', name: 'readable', type: 'BASE TABLE', privileges: ['SELECT'], column_privileges: [] },
    ]);
  });

  test('list_objects lists views and sequences the role cannot access', async () => {
    const views = await call('list_objects', { schema_name: 'inv', object_type: 'view' });
    const sequences = await call('list_objects', { schema_name: 'inv', object_type: 'sequence' });

    expect(views).toEqual([{ schema: 'inv', name: 'v', type: 'VIEW', privileges: [], column_privileges: [] }]);
    expect(sequences).toEqual([{ schema: 'inv', name: 'hidden_id_seq', data_type: 'integer', privileges: [] }]);
  });

  test('get_object_details shows columns with their full types and constraints in key order', async () => {
    const details = await call('get_object_details', {
      schema_name: 'inv',
      object_name: 'hidden',
      object_type: 'table',
    });

    expect(details).toMatchObject({
      basic: { schema: 'inv', name: 'hidden', type: 'table', privileges: [] },
      columns: [
        { column: 'id', data_type: 'integer', is_nullable: 'NO', default: "nextval('inv.hidden_id_seq'::regclass)" },
        { column: 'code', data_type: 'character varying(12)', is_nullable: 'NO', default: "'x'::character varying" },
        { column: 'tags', data_type: 'text[]', is_nullable: 'YES', default: null },
        { column: 'a', data_type: 'integer', is_nullable: 'YES', default: null },
        { column: 'b', data_type: 'integer', is_nullable: 'YES', default: null },
        { column: 'r', data_type: 'inv.required_int', is_nullable: 'NO', default: null },
      ],
      constraints: [
        { name: 'hidden_a_check', type: 'CHECK', columns: ['a'] },
        { name: 'hidden_ab_key', type: 'UNIQUE', columns: ['b', 'a'] },
        { name: 'hidden_pkey', type: 'PRIMARY KEY', columns: ['id'] },
      ],
    });
  });

  test('get_object_details gives a table its privileges and an object of another kind nothing', async () => {
    const readable = await call('get_object_details', {
      schema_name: 'inv',
      object_name: 'readable',
      object_type: 'table',
    });
    const view = await call('get_object_details', { schema_name: 'inv', object_name: 'v', object_type: 'view' });
    const tableAsView = await call('get_object_details', {
      schema_name: 'inv',
      object_name: 'hidden',
      object_type: 'view',
    });

    expect(readable).toEqual({
      basic: { schema: 'inv', name: 'readable', type: 'table', privileges: ['SELECT'], column_privileges: [] },
      columns: [{ column: 'id', data_type: 'integer', is_nullable: 'YES', default: null, privileges: ['SELECT'] }],
      constraints: [],
      indexes: [],
    });
    expect(view).toMatchObject({
      basic: { schema: 'inv', name: 'v', type: 'view', privileges: [] },
      columns: [{ column: 'id', data_type: 'integer' }],
    });
    expect(tableAsView).toEqual({});
  });

  test('get_object_details shows what a role with column grants may do on each column', async () => {
    const details = await call('get_object_details', {
      schema_name: 'inv',
      object_name: 'partial',
      object_type: 'table',
    });

    expect(details).toMatchObject({
      basic: { privileges: [], column_privileges: ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] },
      columns: [
        { column: 'id', privileges: ['SELECT'] },
        { column: 'secret', privileges: [] },
        { column: 'note', privileges: ['INSERT', 'UPDATE', 'REFERENCES'] },
      ],
    });
  });

  test('get_object_details shows a sequence the role cannot access', async () => {
    const details = await call('get_object_details', {
      schema_name: 'inv',
      object_name: 'hidden_id_seq',
      object_type: 'sequence',
    });

    expect(details).toEqual({
      schema: 'inv',
      name: 'hidden_id_seq',
      data_type: 'integer',
      start_value: '1',
      increment: '1',
      privileges: [],
    });
  });
});
