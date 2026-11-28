import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { toJson } from '../json.ts';
import * as cell from '../sql/cells.ts';
import type { SqlExecutor } from '../sql/safe-sql.ts';
import { SafeSqlDriver, queryRows } from '../sql/safe-sql.ts';
import type { Row } from '../sql/sql-driver.ts';
import { formatError, formatTextResponse } from './result.ts';

/*
 * The listings read pg_catalog rather than information_schema: the information_schema views show only objects the
 * current role owns or holds a privilege on, so a role without grants saw an empty schema. Each object instead
 * carries the privileges the role holds on it.
 */

/** A text[] of the privileges `check(<oid>, '<privilege>')` grants, in the given order; empty when none. */
function privilegesSql(check: string, oid: string, privileges: readonly string[]): string {
  const cases = privileges.map((p) => `CASE WHEN ${check}(${oid}, '${p}') THEN '${p}' END`);
  return `array_remove(ARRAY[${cases.join(', ')}]::text[], NULL)`;
}

const SCHEMA_PRIVILEGES = privilegesSql('has_schema_privilege', 'n.oid', ['USAGE', 'CREATE']);
const TABLE_PRIVILEGES = privilegesSql('has_table_privilege', 'c.oid', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']);
const SEQUENCE_PRIVILEGES = privilegesSql('has_sequence_privilege', 'c.oid', ['USAGE', 'SELECT', 'UPDATE']);

export async function listSchemas(sqlDriver: SqlExecutor): Promise<CallToolResult> {
  const rows = await queryRows(
    sqlDriver,
    `
            SELECT
                n.nspname AS schema_name,
                pg_get_userbyid(n.nspowner) AS schema_owner,
                CASE
                    WHEN n.nspname LIKE 'pg_%' THEN 'System Schema'
                    WHEN n.nspname = 'information_schema' THEN 'System Information Schema'
                    ELSE 'User Schema'
                END AS schema_type,
                ${SCHEMA_PRIVILEGES} AS privileges
            FROM pg_catalog.pg_namespace AS n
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

interface TableSummary {
  schema: string;
  name: string;
  type: string;
  privileges: string[];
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

const toTableSummary = (row: Row): TableSummary => ({
  schema: cell.text(row, 'table_schema'),
  name: cell.text(row, 'table_name'),
  type: cell.text(row, 'table_type'),
  privileges: cell.textArray(row, 'privileges'),
});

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
 * not listed.
 */
function tableKind(objectType: 'table' | 'view', tableType: string, relkinds: string): ObjectKind {
  return {
    async list(sqlDriver, schemaName) {
      const rows = await SafeSqlDriver.executeParamQuery(
        sqlDriver,
        `
                SELECT n.nspname AS table_schema, c.relname AS table_name, {} AS table_type,
                       ${TABLE_PRIVILEGES} AS privileges
                FROM pg_catalog.pg_class AS c
                JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
                WHERE n.nspname = {} AND c.relkind IN (${relkinds})
                ORDER BY c.relname
                `,
        [tableType, schemaName]
      );
      return rows.map(toTableSummary);
    },
    details: (sqlDriver, schemaName, objectName) =>
      tableDetails(sqlDriver, schemaName, objectName, objectType, relkinds),
  };
}

const SEQUENCE_SELECT = `
                SELECT n.nspname AS sequence_schema, c.relname AS sequence_name,
                       format_type(s.seqtypid, NULL) AS data_type,
                       s.seqstart::text AS start_value, s.seqincrement::text AS increment,
                       ${SEQUENCE_PRIVILEGES} AS privileges
                FROM pg_catalog.pg_sequence AS s
                JOIN pg_catalog.pg_class AS c ON c.oid = s.seqrelid
                JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace`;

const sequenceKind: ObjectKind = {
  async list(sqlDriver, schemaName) {
    const rows = await SafeSqlDriver.executeParamQuery(
      sqlDriver,
      `${SEQUENCE_SELECT}
                WHERE n.nspname = {}
                ORDER BY c.relname
                `,
      [schemaName]
    );
    return rows.map(toSequenceSummary);
  },
  async details(sqlDriver, schemaName, objectName) {
    const rows = await SafeSqlDriver.executeParamQuery(
      sqlDriver,
      `${SEQUENCE_SELECT}
                WHERE n.nspname = {} AND c.relname = {}
                `,
      [schemaName, objectName]
    );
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

const objectKinds: Record<string, ObjectKind> = {
  table: tableKind('table', 'BASE TABLE', `'r', 'p'`),
  view: tableKind('view', 'VIEW', `'v'`),
  sequence: sequenceKind,
  extension: extensionKind,
};

/** Runs `run` for a supported object type; an unknown type is a tool error. */
async function withObjectKind(
  objectType: string,
  run: (kind: ObjectKind) => Promise<unknown>
): Promise<CallToolResult> {
  const kind = Object.hasOwn(objectKinds, objectType) ? objectKinds[objectType] : undefined;
  if (!kind) {
    return formatError(`Unsupported object type: ${objectType}`);
  }
  return formatTextResponse(toJson(await run(kind)));
}

export async function listObjects(
  sqlDriver: SqlExecutor,
  schemaName: string,
  objectType: string
): Promise<CallToolResult> {
  return await withObjectKind(objectType, (kind) => kind.list(sqlDriver, schemaName));
}

async function tableDetails(
  sqlDriver: SqlExecutor,
  schemaName: string,
  objectName: string,
  objectType: 'table' | 'view',
  relkinds: string
): Promise<unknown> {
  // The relation's oid, or no row when it does not exist as this kind.
  const relation = `
                SELECT c.oid FROM pg_catalog.pg_class AS c
                JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
                WHERE n.nspname = {} AND c.relname = {} AND c.relkind IN (${relkinds})`;

  // A generated column's expression is in pg_attrdef too, but it is not a default.
  const colRows = await SafeSqlDriver.executeParamQuery(
    sqlDriver,
    `
                SELECT a.attname AS column_name,
                       format_type(a.atttypid, a.atttypmod) AS data_type,
                       CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END AS is_nullable,
                       CASE WHEN a.attgenerated = '' THEN pg_get_expr(d.adbin, d.adrelid) END AS column_default
                FROM pg_catalog.pg_attribute AS a
                LEFT JOIN pg_catalog.pg_attrdef AS d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                WHERE a.attrelid = (${relation}) AND a.attnum > 0 AND NOT a.attisdropped
                ORDER BY a.attnum
                `,
    [schemaName, objectName]
  );
  const columns = colRows.map((r) => ({
    column: cell.text(r, 'column_name'),
    data_type: cell.text(r, 'data_type'),
    is_nullable: cell.text(r, 'is_nullable'),
    default: cell.nullableText(r, 'column_default'),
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
                WHERE con.conrelid = (${relation}) AND con.contype IN ('p', 'u', 'f', 'c', 'x')
                ORDER BY con.conname
                `,
    [schemaName, objectName]
  );
  const constraints = conRows.map((r) => ({
    name: cell.text(r, 'constraint_name'),
    type: cell.text(r, 'constraint_type'),
    columns: cell.textArray(r, 'columns'),
  }));

  const idxRows = await SafeSqlDriver.executeParamQuery(
    sqlDriver,
    `
                SELECT indexname, indexdef
                FROM pg_indexes
                WHERE schemaname = {} AND tablename = {}
                `,
    [schemaName, objectName]
  );
  const indexes = idxRows.map((r) => ({
    name: cell.text(r, 'indexname'),
    definition: cell.text(r, 'indexdef'),
  }));

  return {
    basic: { schema: schemaName, name: objectName, type: objectType },
    columns,
    constraints,
    indexes,
  };
}

export async function getObjectDetails(
  sqlDriver: SqlExecutor,
  schemaName: string,
  objectName: string,
  objectType: string
): Promise<CallToolResult> {
  return await withObjectKind(objectType, (kind) => kind.details(sqlDriver, schemaName, objectName));
}
