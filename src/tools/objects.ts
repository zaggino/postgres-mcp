import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import { toJson } from '../json.ts';
import * as cell from '../sql/cells.ts';
import { getPostgresVersion } from '../sql/extension-utils.ts';
import type { SqlExecutor } from '../sql/safe-sql.ts';
import { SafeSqlDriver, queryRows } from '../sql/safe-sql.ts';
import type { Row } from '../sql/sql-driver.ts';
import type { ToolArgs } from './define.ts';
import { DatabaseTool } from './define.ts';
import { formatTextResponse } from './result.ts';

/*
 * The listings read pg_catalog rather than information_schema: the information_schema views show only objects the
 * current role owns or holds a privilege on, so a role without grants saw an empty schema. Each object instead
 * carries the privileges the role holds on it.
 */

/** A text[] of the privileges `check(<target>, '<privilege>')` grants, in the given order; empty when none. */
function privilegesSql(check: string, target: string, privileges: readonly string[]): string {
  const cases = privileges.map((p) => `CASE WHEN ${check}(${target}, '${p}') THEN '${p}' END`);
  return `array_remove(ARRAY[${cases.join(', ')}]::text[], NULL)`;
}

const SCHEMA_PRIVILEGES = privilegesSql('has_schema_privilege', 'n.oid', ['USAGE', 'CREATE']);
const TABLE_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
/** The privileges that can be granted on a single column. */
const COLUMN_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'];
const SEQUENCE_PRIVILEGES = privilegesSql('has_sequence_privilege', 'c.oid', ['USAGE', 'SELECT', 'UPDATE']);

async function listSchemas(sqlDriver: SqlExecutor): Promise<CallToolResult> {
  const rows = await queryRows(
    sqlDriver,
    `
            SELECT
                n.nspname AS schema_name,
                pg_get_userbyid(n.nspowner) AS schema_owner,
                CASE
                    WHEN n.nspname LIKE 'pg\\_%' THEN 'System Schema'
                    WHEN n.nspname = 'information_schema' THEN 'System Information Schema'
                    ELSE 'User Schema'
                END AS schema_type,
                ${SCHEMA_PRIVILEGES} AS privileges
            FROM pg_catalog.pg_namespace AS n
            -- TOAST and per-session temporary schemas hold no objects to work with.
            WHERE n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp\\_%'
            ORDER BY schema_type, schema_name
            `
  );
  const schemas = rows.map((row) => ({
    schema_name: cell.text(row, 'schema_name'),
    schema_owner: cell.text(row, 'schema_owner'),
    schema_type: cell.text(row, 'schema_type'),
    privileges: cell.textArray(row, 'privileges'),
  }));
  return formatTextResponse(toJson(schemas));
}

export const listSchemasTool = DatabaseTool.text({
  name: 'list_schemas',
  description: 'List all schemas in the database',
  inputSchema: {},
  annotations: { title: 'List Schemas', readOnlyHint: true },
  errorLog: 'Error listing schemas',
  body: listSchemas,
});

interface TableSummary {
  schema: string;
  name: string;
  type: string;
  privileges: string[];
  /** Held on at least one column, but not on the whole table. */
  column_privileges: string[];
}

interface SequenceSummary {
  schema: string;
  name: string;
  data_type: string;
  privileges: string[];
}

interface SequenceDetails extends SequenceSummary {
  start_value: string;
  increment: string;
}

interface ExtensionInfo {
  name: string;
  version: string;
  relocatable: boolean;
}

const toSequenceSummary = (row: Row): SequenceSummary => ({
  schema: cell.text(row, 'sequence_schema'),
  name: cell.text(row, 'sequence_name'),
  data_type: cell.text(row, 'data_type'),
  privileges: cell.textArray(row, 'privileges'),
});

const toSequenceDetails = (row: Row): SequenceDetails => ({
  ...toSequenceSummary(row),
  start_value: cell.text(row, 'start_value'),
  increment: cell.text(row, 'increment'),
});

const toExtensionInfo = (row: Row): ExtensionInfo => ({
  name: cell.text(row, 'extname'),
  version: cell.text(row, 'extversion'),
  relocatable: cell.boolean(row, 'extrelocatable'),
});

interface ObjectKind {
  list: (sqlDriver: SqlExecutor, schemaName: string) => Promise<unknown>;
  details: (sqlDriver: SqlExecutor, schemaName: string, objectName: string) => Promise<unknown>;
}

/**
 * Tables and views differ only in their `pg_class.relkind` values and the `type` label, which keeps the
 * information_schema `table_type` names. Partitioned tables count as tables; materialized views and foreign tables are
 * neither, so they are not listed and have no details.
 */
function tableKind(objectType: 'table' | 'view', tableType: string, relkinds: readonly string[]): ObjectKind {
  const selectFor = (version: number): string => {
    // has_table_privilege rejects MAINTAIN before PostgreSQL 17.
    const tablePrivileges = version >= 17 ? [...TABLE_PRIVILEGES, 'MAINTAIN'] : TABLE_PRIVILEGES;
    return `
                SELECT c.oid, n.nspname AS table_schema, c.relname AS table_name,
                       ${privilegesSql('has_table_privilege', 'c.oid', tablePrivileges)} AS privileges,
                       ${privilegesSql('has_any_column_privilege', 'c.oid', COLUMN_PRIVILEGES)} AS any_column_privileges
                FROM pg_catalog.pg_class AS c
                JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
                WHERE c.relkind IN (${relkinds.map((kind) => `'${kind}'`).join(', ')}) AND n.nspname = {}`;
  };
  const toSummary = (row: Row): TableSummary => {
    const privileges = cell.textArray(row, 'privileges');
    return {
      schema: cell.text(row, 'table_schema'),
      name: cell.text(row, 'table_name'),
      type: tableType,
      privileges,
      // has_any_column_privilege is also true for a privilege held on the whole table.
      column_privileges: cell.textArray(row, 'any_column_privileges').filter((p) => !privileges.includes(p)),
    };
  };

  return {
    async list(sqlDriver, schemaName) {
      const select = selectFor(await getPostgresVersion(sqlDriver));
      const rows = await SafeSqlDriver.executeParamQuery(sqlDriver, `${select} ORDER BY c.relname`, [schemaName]);
      return rows.map(toSummary);
    },
    async details(sqlDriver, schemaName, objectName) {
      const select = selectFor(await getPostgresVersion(sqlDriver));
      const rows = await SafeSqlDriver.executeParamQuery(sqlDriver, `${select} AND c.relname = {}`, [
        schemaName,
        objectName,
      ]);
      const [row] = rows;
      if (!row) {
        return {};
      }
      return {
        // The list summary with the object type as its label.
        basic: { ...toSummary(row), type: objectType },
        ...(await tableContents(sqlDriver, cell.integer(row, 'oid'))),
      };
    },
  };
}

const SEQUENCE_SELECT = `
                SELECT n.nspname AS sequence_schema, c.relname AS sequence_name,
                       format_type(s.seqtypid, NULL) AS data_type,
                       s.seqstart::text AS start_value, s.seqincrement::text AS increment,
                       ${SEQUENCE_PRIVILEGES} AS privileges
                FROM pg_catalog.pg_sequence AS s
                JOIN pg_catalog.pg_class AS c ON c.oid = s.seqrelid
                JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
                WHERE n.nspname = {}`;

const sequenceKind: ObjectKind = {
  async list(sqlDriver, schemaName) {
    const rows = await SafeSqlDriver.executeParamQuery(sqlDriver, `${SEQUENCE_SELECT} ORDER BY c.relname`, [
      schemaName,
    ]);
    return rows.map(toSequenceSummary);
  },
  async details(sqlDriver, schemaName, objectName) {
    const rows = await SafeSqlDriver.executeParamQuery(sqlDriver, `${SEQUENCE_SELECT} AND c.relname = {}`, [
      schemaName,
      objectName,
    ]);
    const [row] = rows;
    return row ? toSequenceDetails(row) : {};
  },
};

const extensionKind: ObjectKind = {
  // Extensions are not schema-specific
  async list(sqlDriver) {
    const rows = await queryRows(
      sqlDriver,
      `
                SELECT extname, extversion, extrelocatable
                FROM pg_extension
                ORDER BY extname
                `
    );
    return rows.map(toExtensionInfo);
  },
  async details(sqlDriver, _schemaName, objectName) {
    const rows = await SafeSqlDriver.executeParamQuery(
      sqlDriver,
      `
                SELECT extname, extversion, extrelocatable
                FROM pg_extension
                WHERE extname = {}
                `,
      [objectName]
    );
    const [row] = rows;
    return row ? toExtensionInfo(row) : {};
  },
};

/** The object types list_objects and get_object_details accept; the tool schema is built from this list. */
const OBJECT_TYPES = ['table', 'view', 'sequence', 'extension'] as const;
type ObjectType = (typeof OBJECT_TYPES)[number];

const objectKinds: Record<ObjectType, ObjectKind> = {
  table: tableKind('table', 'BASE TABLE', ['r', 'p']),
  view: tableKind('view', 'VIEW', ['v']),
  sequence: sequenceKind,
  extension: extensionKind,
};

const objectTypeSchema = z
  .enum(OBJECT_TYPES)
  .default('table')
  .describe(`Object type: ${OBJECT_TYPES.map((type) => `'${type}'`).join(', ')}`);

const listObjectsInput = {
  schema_name: z.string().describe('Schema name'),
  object_type: objectTypeSchema,
};

/** Exported for the tests, which call the body directly. */
export async function listObjects(
  sqlDriver: SqlExecutor,
  { schema_name, object_type }: ToolArgs<typeof listObjectsInput>
): Promise<CallToolResult> {
  return formatTextResponse(toJson(await objectKinds[object_type].list(sqlDriver, schema_name)));
}

export const listObjectsTool = DatabaseTool.text({
  name: 'list_objects',
  description: 'List objects in a schema',
  inputSchema: listObjectsInput,
  annotations: { title: 'List Objects', readOnlyHint: true },
  errorLog: 'Error listing objects',
  body: listObjects,
});

/** The columns, constraints and indexes of the table or view with this oid. */
async function tableContents(sqlDriver: SqlExecutor, oid: number) {
  // A generated column's expression is in pg_attrdef too, but it is not a default. A column of a NOT NULL domain
  // is not nullable, as information_schema reports it.
  const colRows = await SafeSqlDriver.executeParamQuery(
    sqlDriver,
    `
                SELECT a.attname AS column_name,
                       format_type(a.atttypid, a.atttypmod) AS data_type,
                       CASE WHEN a.attnotnull OR (t.typtype = 'd' AND t.typnotnull) THEN 'NO' ELSE 'YES' END
                           AS is_nullable,
                       CASE WHEN a.attgenerated = '' THEN pg_get_expr(d.adbin, d.adrelid) END AS column_default,
                       ${privilegesSql('has_column_privilege', 'a.attrelid, a.attnum', COLUMN_PRIVILEGES)} AS privileges
                FROM pg_catalog.pg_attribute AS a
                JOIN pg_catalog.pg_type AS t ON t.oid = a.atttypid
                LEFT JOIN pg_catalog.pg_attrdef AS d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                WHERE a.attrelid = {}::oid AND a.attnum > 0 AND NOT a.attisdropped
                ORDER BY a.attnum
                `,
    [oid]
  );
  const columns = colRows.map((r) => ({
    column: cell.text(r, 'column_name'),
    data_type: cell.text(r, 'data_type'),
    is_nullable: cell.text(r, 'is_nullable'),
    default: cell.nullableText(r, 'column_default'),
    privileges: cell.textArray(r, 'privileges'),
  }));

  // NOT NULL is reported per column above, not as a constraint.
  const conRows = await SafeSqlDriver.executeParamQuery(
    sqlDriver,
    `
                SELECT con.conname AS constraint_name,
                       CASE con.contype
                           WHEN 'p' THEN 'PRIMARY KEY'
                           WHEN 'u' THEN 'UNIQUE'
                           WHEN 'f' THEN 'FOREIGN KEY'
                           WHEN 'c' THEN 'CHECK'
                           WHEN 'x' THEN 'EXCLUDE'
                       END AS constraint_type,
                       ARRAY(
                           SELECT a.attname::text
                           FROM pg_catalog.pg_attribute AS a
                           WHERE a.attrelid = con.conrelid AND a.attnum = ANY(con.conkey)
                           ORDER BY array_position(con.conkey, a.attnum)
                       ) AS columns
                FROM pg_catalog.pg_constraint AS con
                WHERE con.conrelid = {}::oid AND con.contype IN ('p', 'u', 'f', 'c', 'x')
                ORDER BY con.conname
                `,
    [oid]
  );
  const constraints = conRows.map((r) => ({
    name: cell.text(r, 'constraint_name'),
    type: cell.text(r, 'constraint_type'),
    columns: cell.textArray(r, 'columns'),
  }));

  const idxRows = await SafeSqlDriver.executeParamQuery(
    sqlDriver,
    `
                SELECT i.relname AS indexname, pg_get_indexdef(i.oid) AS indexdef
                FROM pg_catalog.pg_index AS x
                JOIN pg_catalog.pg_class AS i ON i.oid = x.indexrelid
                WHERE x.indrelid = {}::oid
                ORDER BY i.relname
                `,
    [oid]
  );
  const indexes = idxRows.map((r) => ({
    name: cell.text(r, 'indexname'),
    definition: cell.text(r, 'indexdef'),
  }));

  return { columns, constraints, indexes };
}

const getObjectDetailsInput = {
  schema_name: z.string().describe('Schema name'),
  object_name: z.string().describe('Object name'),
  object_type: objectTypeSchema,
};

async function getObjectDetails(
  sqlDriver: SqlExecutor,
  { schema_name, object_name, object_type }: ToolArgs<typeof getObjectDetailsInput>
): Promise<CallToolResult> {
  return formatTextResponse(toJson(await objectKinds[object_type].details(sqlDriver, schema_name, object_name)));
}

export const getObjectDetailsTool = DatabaseTool.text({
  name: 'get_object_details',
  description: 'Show detailed information about a database object',
  inputSchema: getObjectDetailsInput,
  annotations: { title: 'Get Object Details', readOnlyHint: true },
  errorLog: 'Error getting object details',
  body: getObjectDetails,
});
